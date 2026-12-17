#!/usr/bin/env node
/**
 * fetch-fairyanime.js
 * สร้าง / อัปเดต playlist JSON จาก fairyanime.net พร้อม metadata จาก TMDB
 *
 * ─── หมายเหตุ ────────────────────────────────────────────────────────────
 *   - แหล่ง: fairyanime.net
 *   - Stream URL: anime.tonytonychopper.net/file2/{INNER_ID}/ (CORS ผ่าน proxy)
 *   - รองรับทั้ง listing URL และ episode URL
 *   - --split-eps=N,M:k TMDB ตอน N ถูกเว็บแบ่งเป็น 2 ตอน (M:k = แบ่ง k ตอน)
 *     ชื่อออกเป็น "ตอน N (1/2)" และตอนถัดไปเลขตาม TMDB ไม่ drift
 *   - --multi-season เว็บรวมทุก season เป็นลิสต์เดียว → แบ่งลง season ตาม TMDB
 *     ใช้เมื่อผลรวม episode_count ตรงกับจำนวนตอน source เป๊ะ
 *     เลขตอนตาม episode_number ของ TMDB (ปกติเริ่ม 1 ใหม่ทุก season)
 *   - --season-map=A,B ระบุจำนวนตอนของแต่ละ season เอง (เมื่อ auto ไม่ลงตัว)
 *   - --auto-split ตรวจจับตอนพิเศษเองจาก runtime ของ TMDB — ใช้เมื่อจำนวนตอน
 *     ลงตัวเป๊ะเท่านั้น (ถ้าใส่ --split-eps เองจะใช้ค่าที่ใส่)
 *   - --only-new ใช้ stream URL เดิมของตอนที่มีในไฟล์อยู่แล้ว ดึงใหม่เฉพาะตอนใหม่ (series)
 *   - Shared logic อยู่ใน tools/lib/
 */

const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');

const { loadEnv } = require('./lib/env');
const { parseArgs } = require('./lib/cli');
const { makePaths } = require('./lib/type-config');
const utils = require('./lib/utils');
const tmdb = require('./lib/tmdb');
const io = require('./lib/playlist-io');
const { runUpdateMeta } = require('./lib/update-meta');
const { buildEpisodeMap, suggestSplitEps, applyMeasuredSplit } = require('./lib/episode-map');
const { prepareMultiSeason, episodeAt, writeMultiSeason } = require('./lib/season-map');
const { carryOverFetchedSkips } = require('./lib/skip-times');
const { createStreamReuse } = require('./lib/stream-reuse');

loadEnv(__dirname);

const cli = parseArgs();
let { tmdbKey, customOutput, mainSlugArg, idPrefixArg,
      trackName, isDubbedTrack, seasonNum, seasonName,
      updateMeta, updateMetaMode, noTouch, forceTmdbId, tmdbSeasonNum,
      epOffset, splitEps, autoSplit, seasonMap, multiSeason, typeArg, filterTrack, onlyNew } = cli;
const firstEpUrl = cli.seriesUrl;
const hlsProxy = (process.env.HLS_PROXY_URL || '').replace(/\/$/, '');
const epOffsetArg = cli.get('--ep-offset');

if (!firstEpUrl && !updateMeta) {
  console.error('Usage: node fetch-fairyanime.js <url> [--track=th|subth] [--season=N] [--output=FILE]');
  console.error('       node fetch-fairyanime.js --update-meta[=poster|cover|title] [--season=N] [--track=th|subth] --output=FILE.txt');
  process.exit(1);
}

const { isMovie, playlistDir: PLAYLIST_DIR, indexPath: INDEX_PATH, githubRawBase: GITHUB_RAW_BASE } =
  makePaths({ typeArg, scriptDir: __dirname });

const FAIRY_BASE = 'https://fairyanime.net';
const MAX_EPISODES = 200;
const STATION_REFERER = 'https://fairyanime.net/';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
  'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

// ───── Source-specific helpers ─────
async function fetchText(url, extraHeaders = {}) {
  const res = await fetch(url, { headers: { ...HEADERS, ...extraHeaders } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

function extractPageId(url) {
  const m = url.match(/\/watch\/([^/.]+)/);
  return m ? m[1] : null;
}

function cleanSiteTitle(rawTitle) {
  return rawTitle
    .replace(/\s*-\s*FairyAnime[^-]*$/i, '')
    .replace(/\s*ตอนที่\s*\d+.*$/, '')
    .trim();
}

function extractEpNum(rawTitle) {
  const m = rawTitle.match(/ตอนที่\s*(\d+)/);
  return m ? parseInt(m[1]) : null;
}

/** hostname ไม่มี www — หน้าเว็บอาจมีลิงก์โฆษณาไปเว็บอื่นที่มี /watch/ เหมือนกัน */
function hostOf(u, base) {
  try {
    return new URL(u, base).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

async function fetchEpisodePage(url) {
  const html = await fetchText(url, { Referer: FAIRY_BASE + '/' });
  const $ = cheerio.load(html);

  const pageId = extractPageId(url);
  const rawTitle = $('title').first().text().trim();

  let nextUrl = null;
  $('a[href*="/watch/"]').each((_, el) => {
    const text = $(el).text();
    if (/ถัดไป|next/i.test(text)) {
      const href = $(el).attr('href');
      const full = href && (href.startsWith('http') ? href : `${FAIRY_BASE}${href}`);
      if (full && hostOf(full) === hostOf(FAIRY_BASE)) nextUrl = full;
    }
  });

  const posterImg =
    $('meta[property="og:image"]').attr('content') ||
    $('meta[name="og:image"]').attr('content') ||
    $('.poster img, .thumb img').first().attr('src') ||
    '';

  return { pageId, rawTitle, nextUrl, posterImg };
}

async function fetchPlaybackId(pageId) {
  const url = `${FAIRY_BASE}/base/${pageId}/`;
  const js = await fetchText(url, { Referer: FAIRY_BASE + '/' });
  const m = js.match(/playback\/[fv]\/([A-Za-z0-9_-]+)/);
  if (!m) throw new Error(`ไม่พบ PLAYBACK_ID จาก base endpoint (pageId=${pageId})`);
  return m[1];
}

async function fetchInnerId(playbackId, pageId) {
  const url = `https://streaming.tonytonychopper.com/playback/v/${playbackId}/`;
  const referer = `${FAIRY_BASE}/watch/${pageId}.html`;
  const html = await fetchText(url, { Referer: referer });
  // 2 รูปแบบ: /v2/{id} (ใหม่/1080p) หรือ /v/{id} (เก่า/360p)
  const m = html.match(/anime\.tonytonychopper\.net\/(v2?)\/([A-Za-z0-9_-]+)/);
  if (!m) throw new Error(`ไม่พบ INNER_ID จาก streaming page (playbackId=${playbackId})`);
  return { versionPath: m[1], innerId: m[2] };
}

async function getStreamInfo(epUrl) {
  const pageId = extractPageId(epUrl);
  if (!pageId) throw new Error(`ไม่สามารถ extract PAGE_ID จาก ${epUrl}`);
  const playbackId = await fetchPlaybackId(pageId);
  const { versionPath, innerId } = await fetchInnerId(playbackId, pageId);
  const filePath = versionPath === 'v2' ? 'file2' : 'file';
  return {
    streamUrl: `https://anime.tonytonychopper.net/${filePath}/${innerId}/`,
    streamReferer: `https://anime.tonytonychopper.net/${versionPath}/${innerId}`,
  };
}

async function parseListingPage(listingUrl, wantTrack) {
  console.log(`\n📄 ตรวจพบหน้า listing: ${listingUrl}`);
  const html = await fetchText(listingUrl, { Referer: FAIRY_BASE + '/' });
  const $ = cheerio.load(html);

  const rawTitle = $('title').first().text().trim();
  const seriesTitle = cleanSiteTitle(rawTitle);
  const posterImg =
    $('meta[property="og:image"]').attr('content') ||
    $('meta[name="og:image"]').attr('content') ||
    $('.poster img, .thumb img').first().attr('src') ||
    '';

  // Group episode links by track (detect จาก anchor text)
  // หน้า listing แบบ multi-track: anchor text จะมีคำว่า "พากย์ไทย" หรือ "ซับไทย"/"เสียงไทย"
  const dubEps = [];
  const subEps = [];
  const otherEps = [];
  const seenUrls = new Set();

  $('a[href*="/watch/"]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    const fullUrl = href.startsWith('http') ? href : `${FAIRY_BASE}${href}`;
    if (hostOf(fullUrl) !== hostOf(FAIRY_BASE)) return;
    const text = $(el).text().trim();
    if (/ถัดไป|next|ก่อนหน้า|prev/i.test(text)) return;
    if (seenUrls.has(fullUrl)) return;
    seenUrls.add(fullUrl);

    const epNum = extractEpNum(text);
    const epObj = { url: fullUrl, rawTitle: text, epNum };
    if (/พากย์/i.test(text))                       dubEps.push(epObj);
    else if (/ซับไทย|เสียงไทย/i.test(text))         subEps.push(epObj);
    else                                            otherEps.push(epObj);
  });

  // Build sections + fill epNum/pageId
  const sections = [];
  if (dubEps.length) sections.push({ track: 'th',    name: 'พากย์ไทย', episodes: dubEps });
  if (subEps.length) sections.push({ track: 'subth', name: 'ซับไทย',   episodes: subEps });
  // ไม่มี marker → ถือเป็น 1 section ทั่วไป (ขึ้นกับ default --track ของ user)
  if (!sections.length && otherEps.length) {
    sections.push({ track: wantTrack || 'subth', name: 'all', episodes: otherEps });
  }

  for (const sec of sections) {
    sec.episodes.forEach((ep, i) => {
      if (!ep.epNum) ep.epNum = i + 1;
      ep.pageId = extractPageId(ep.url) || '';
    });
    sec.episodes.sort((a, b) => a.epNum - b.epNum);
  }

  console.log(`✅ Series: "${seriesTitle}"`);
  console.log(`✅ พบ ${sections.length} section(s):`);
  sections.forEach((s) => console.log(`   • ${s.name} (${s.track}) — ${s.episodes.length} ตอน`));

  // เลือก section ตาม wantTrack
  let chosen;
  if (sections.length === 1) {
    chosen = sections[0];
  } else {
    chosen = sections.find((s) => s.track === wantTrack);
    if (!chosen) {
      console.warn(`⚠️  ไม่พบ section ที่ตรงกับ --track=${wantTrack} — ใช้ section แรก (${sections[0].name})`);
      chosen = sections[0];
    }
  }
  console.log(`📌 ใช้ section: "${chosen.name}" (${chosen.track}) — ${chosen.episodes.length} ตอน`);

  return { episodes: chosen.episodes, seriesTitle, posterImg };
}

async function crawlEpisodes(startUrl, wantTrack) {
  if (!startUrl.includes('/watch/')) return parseListingPage(startUrl, wantTrack);

  console.log(`\n📄 เริ่ม crawl จาก: ${startUrl}`);
  const episodes = [];
  let currentUrl = startUrl;
  let isFirst = true;
  let seriesTitle = '';
  let posterImg = '';

  while (currentUrl && episodes.length < MAX_EPISODES) {
    const epNum = episodes.length + 1;
    process.stdout.write(`  ตอน ${epNum} — ${currentUrl} ...`);

    let pageData;
    try { pageData = await fetchEpisodePage(currentUrl); }
    catch (err) { console.warn(` ⚠️  fetch หน้าล้มเหลว: ${err.message}`); break; }

    const { pageId, rawTitle, nextUrl, posterImg: epPoster } = pageData;
    if (isFirst) {
      seriesTitle = cleanSiteTitle(rawTitle);
      posterImg = epPoster;
      isFirst = false;
      console.log(`\n✅ Series: "${seriesTitle}"`);
      process.stdout.write(`  ตอน ${epNum} — ${currentUrl} ...`);
    }

    const epNumFromTitle = extractEpNum(rawTitle) ?? epNum;
    episodes.push({ url: currentUrl, pageId: pageId || '', rawTitle, epNum: epNumFromTitle });
    process.stdout.write(` ✅ (ตอนที่ ${epNumFromTitle})\n`);

    if (!nextUrl || nextUrl === currentUrl) break;
    currentUrl = nextUrl;
    await utils.sleep(500);
  }

  if (episodes.length >= MAX_EPISODES) console.warn(`⚠️  หยุดที่ ${MAX_EPISODES} ตอน (ถึงขีดจำกัด)`);
  console.log(`✅ รวม ${episodes.length} ตอน`);
  return { episodes, seriesTitle, posterImg };
}

// ───── Main ─────
async function main() {
  if (updateMeta) {
    await runUpdateMeta({
      playlistDir: PLAYLIST_DIR, indexPath: INDEX_PATH, githubRawBase: GITHUB_RAW_BASE,
      isMovie, tmdbKey, customOutput, seasonName, filterTrack,
      updateMetaMode, forceTmdbId, noTouch,
    });
    return;
  }

  try {
    const urls = firstEpUrl.split(',').map((u) => u.trim()).filter(Boolean);
    const isMultiUrl = urls.length > 1;
    const wantTrack = cli.trackArg === 'subth' ? 'subth' : 'th';
    let rawSeriesTitle = '', rawPoster = '';
    let episodes = [];

    for (let ui = 0; ui < urls.length; ui++) {
      if (isMultiUrl) console.log(`\n📡 Fetch part ${ui + 1}/${urls.length}: ${urls[ui]}`);
      const result = await crawlEpisodes(urls[ui], wantTrack);
      if (ui === 0) { rawSeriesTitle = result.seriesTitle; rawPoster = result.posterImg; }

      const offset = episodes.length;
      for (const ep of result.episodes) {
        if (offset > 0) ep.epNum = ep.epNum + offset;
        episodes.push(ep);
      }
      if (isMultiUrl) console.log(`  ✅ พบ ${result.episodes.length} ตอน (รวม ${episodes.length})`);
    }

    if (isMultiUrl && !epOffsetArg) epOffset = 0;
    if (episodes.length === 0) {
      console.error('❌ ไม่พบ episode ใดเลย ตรวจสอบ URL อีกครั้ง');
      process.exit(1);
    }

    let seriesTitle = rawSeriesTitle;
    let posterUrl = rawPoster;
    let seasonPosterUrl = rawPoster;
    let tmdbEpisodes = [];
    let tmdbSeasonName = null;
    let tmdbShow = null;
    let seasonAirDate = '';

    if (tmdbKey) {
      let tmdbResult;
      if (isMovie) {
        if (forceTmdbId) {
          console.log(`\n🎬 ใช้ TMDB ID ที่ระบุ: ${forceTmdbId}`);
          tmdbResult = await tmdb.getTmdbMovieDetail(forceTmdbId, tmdbKey, 'en-US');
        } else {
          console.log('\n🎬 กำลัง search TMDB (movie)...');
          tmdbResult = await tmdb.searchTmdbMovie(rawSeriesTitle, tmdbKey);
        }
        if (tmdbResult) {
          const tmdbEnName = tmdbResult.title || rawSeriesTitle;
          const tmdbThName = await tmdb.getTmdbMovieNameTh(tmdbResult.id, tmdbKey);
          const tmdbName = utils.formatSeriesTitle(tmdbEnName, tmdbThName);
          const tmdbPoster = tmdbResult.poster_path ? `${tmdb.TMDB_IMG}${tmdbResult.poster_path}` : rawPoster;
          console.log(`✅ พบใน TMDB: "${tmdbName}" (ID: ${tmdbResult.id})`);
          tmdbShow = tmdbResult; seriesTitle = tmdbName; posterUrl = tmdbPoster;
        } else { console.warn('⚠️  ไม่พบใน TMDB ใช้ข้อมูลจาก fairyanime แทน'); }
      } else {
        if (forceTmdbId) {
          console.log(`\n🎬 ใช้ TMDB ID ที่ระบุ: ${forceTmdbId}`);
          tmdbResult = await tmdb.getTmdbShow(forceTmdbId, tmdbKey, 'en-US');
        } else {
          console.log('\n🎬 กำลัง search TMDB...');
          tmdbResult = await tmdb.searchTmdbTv(rawSeriesTitle, tmdbKey);
        }
        if (tmdbResult) {
          const tmdbEnName = tmdbResult.name || rawSeriesTitle;
          const tmdbThName = await tmdb.getTmdbShowNameTh(tmdbResult.id, tmdbKey);
          const tmdbName = utils.formatSeriesTitle(tmdbEnName, tmdbThName);
          const tmdbPoster = tmdbResult.poster_path ? `${tmdb.TMDB_IMG}${tmdbResult.poster_path}` : rawPoster;
          console.log(`✅ พบใน TMDB: "${tmdbName}" (ID: ${tmdbResult.id})`);
          tmdbShow = tmdbResult; seriesTitle = tmdbName; posterUrl = tmdbPoster; seasonPosterUrl = tmdbPoster;

          const lookupSeason = tmdbSeasonNum || seasonNum || 1;
          if (tmdbSeasonNum && tmdbSeasonNum !== (seasonNum || 1)) {
            console.log(`📌 TMDB Season override: playlist Season ${seasonNum || 1} → TMDB Season ${tmdbSeasonNum}`);
          }
          if (epOffset > 0) console.log(`📌 Episode offset: +${epOffset} (source ep 1 → TMDB ep ${epOffset + 1})`);

          const biData = await tmdb.getTmdbSeasonBilingual(tmdbResult.id, tmdbKey, lookupSeason);
          tmdbEpisodes = isDubbedTrack ? biData.thEpisodes : biData.enEpisodes;
          if (biData.poster) seasonPosterUrl = biData.poster;
          tmdbSeasonName = biData.seasonName;
          seasonAirDate = biData.air_date || '';
          console.log(`✅ ดึงข้อมูล ${tmdbEpisodes.length} ตอน (Season ${lookupSeason}, ${isDubbedTrack ? 'th-TH w/ EN fallback' : 'en-US'}) จาก TMDB`);
        } else { console.warn('⚠️  ไม่พบใน TMDB ใช้ข้อมูลจาก fairyanime แทน'); }
      }
    } else { console.warn('⚠️  ไม่มี TMDB_API_KEY ข้าม TMDB lookup'); }

    episodes.sort((a, b) => a.epNum - b.epNum);

    const ms = await prepareMultiSeason({
      sourceCount: episodes.length, tmdbShow, tmdbKey, isDubbedTrack, posterUrl,
      multiSeason, seasonMap, isMovie,
      ignoredFlags: {
        '--season': seasonNum != null,
        '--tmdb-season': !!tmdbSeasonNum,
        '--ep-offset': !!epOffset,
        '--auto-split': !!autoSplit,
        '--split-eps': !!splitEps,
      },
    });

    // --split-eps: index-based map เฉพาะเมื่อส่ง flag — เลขตอนปกติของ fairyanime
    // parse จากชื่อฝั่งเว็บ (crawl กลางเรื่อง/มี gap ได้) จึงห้ามเปลี่ยน default behavior
    let resolvedSplitEps = splitEps;
    const epMap = resolvedSplitEps ? buildEpisodeMap({ sourceCount: episodes.length, epOffset, splitEps: resolvedSplitEps }) : null;
    if (!autoSplit && !ms) {
      suggestSplitEps({ sourceCount: episodes.length, tmdbEpisodes, epOffset, splitEps: resolvedSplitEps });
    }

    const slug = customOutput || utils.slugify(seriesTitle.replace(/\[.*?\]/g, '').replace(/\(.*?\)/g, '').trim());
    const slugFile = slug.endsWith('.txt') ? slug : `${slug}.txt`;
    const resolvedIdPrefix = idPrefixArg || String(tmdbShow?.id || '');
    const outputFile = resolvedIdPrefix ? `${resolvedIdPrefix}-${slugFile}` : slugFile;
    const outputPath = path.resolve(PLAYLIST_DIR, outputFile);

    const reuse = createStreamReuse({
      enabled: onlyNew && !isMovie, previous: io.loadPrevious(outputPath, cli.chainBase), chainBase: !!cli.chainBase,
      trackName, sourceUrl: firstEpUrl, seasonName, seasonNum, epOffset: ms ? 0 : epOffset,
    });

    console.log(`\n🔗 กำลัง fetch stream URLs (${episodes.length} ตอน)...`);
    const stations = [];

    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      const epNum = ep.epNum;
      process.stdout.write(`  ตอน ${epNum}/${episodes.length} (${ep.pageId})...`);

      let tmdbEpNum, label, tmdbEp;
      if (ms) {
        ({ label, tmdbEp } = episodeAt(ms, i));
      } else {
        if (epMap) {
          ({ epNum: tmdbEpNum, label } = epMap[i]);
        } else {
          tmdbEpNum = epNum + epOffset;
          label = utils.offsetEpisodeLabel(epNum, epOffset);
        }
        tmdbEp = tmdbEpisodes.find((e) => e.episode_number === tmdbEpNum)
          || (epMap ? tmdbEpisodes[tmdbEpNum - 1] : tmdbEpisodes[epNum - 1 + epOffset]);
      }
      const epTitle = tmdbEp?.name || '';
      const epThumb = tmdbEp?.still_path ? `${tmdb.TMDB_IMG}${tmdbEp.still_path}` : '';

      const old = reuse.find(label, { notUrls: [ep.url], season: ms ? `Season ${ms.assign[i].seasonNum}` : null });
      let finalUrl;
      if (old) {
        finalUrl = old.url;
        console.log(' ♻️  ใช้ลิงก์เดิม');
      } else {
        let streamUrl = null, streamReferer = null;
        try {
          const info = await getStreamInfo(ep.url);
          streamUrl = info.streamUrl; streamReferer = info.streamReferer;
          process.stdout.write(' ✅\n');
        } catch (err) { console.warn(` ⚠️  ${err.message}`); }

        finalUrl = streamUrl || ep.url;
        if (streamUrl && hlsProxy) {
          finalUrl = `${hlsProxy}/?url=${encodeURIComponent(streamUrl)}&referer=${encodeURIComponent(streamReferer)}`;
        }
      }

      stations.push({
        name: utils.buildStationName(label, epTitle, isDubbedTrack),
        ...(epThumb && { image: epThumb }),
        url: finalUrl,
        referer: STATION_REFERER,
        release_date: tmdbEp?.air_date || '',
      });
      if (!old && i < episodes.length - 1) await utils.sleep(500);
    }
    reuse.summary();

    if (autoSplit && !splitEps && !isMovie && !ms) {
      resolvedSplitEps = await applyMeasuredSplit({ stations, tmdbEpisodes, epOffset, isDubbedTrack });
    }

    if (isMovie) {
      const s = stations[0];
      if (!s) { console.error('❌ ไม่พบ stream URL'); process.exit(1); }
      const partSeason = seasonNum || 1;
      const partPlaylist = io.buildPartFile({
        stationImage: tmdb.tmdbBackdropUrl(tmdbShow),
        outputPath, season: partSeason, posterUrl, trackName,
        streamUrl: s.url, sourceUrl: s.referer,
      });
      io.stampPlaylist(partPlaylist, tmdbShow, true);
      fs.writeFileSync(outputPath, JSON.stringify(partPlaylist, null, 4), 'utf-8');
      console.log(`\n📁 บันทึก part file: ${outputPath}`);

      const mainFile = mainSlugArg
        ? (mainSlugArg.endsWith('.txt') ? mainSlugArg : `${mainSlugArg}.txt`)
        : slugFile;
      const mainPath = path.resolve(PLAYLIST_DIR, mainFile);
      const partRawUrl = `${GITHUB_RAW_BASE}${outputFile}`;
      const mainPlaylist = io.upsertMainFile({
        mainPath, franchiseName: seriesTitle, franchisePoster: posterUrl,
        partTitle: seriesTitle, partPoster: posterUrl,
        partFileRawUrl: partRawUrl, season: partSeason,
      });
      io.stampPlaylist(mainPlaylist, tmdbShow, true);
      fs.writeFileSync(mainPath, JSON.stringify(mainPlaylist, null, 4), 'utf-8');
      console.log(`📁 บันทึก main file: ${mainPath}`);

      io.updateIndex({
        indexPath: INDEX_PATH, githubRawBase: GITHUB_RAW_BASE,
        seriesTitle: mainPlaylist.name, posterUrl: mainPlaylist.image, filename: mainFile, upsert: true,
        releaseDate: mainPlaylist.release_date || '',
        updatedAt: mainPlaylist.updated_at,
        seasonCount: null, completion: null,
        partCount: mainPlaylist.part_count ?? null,
      });
    } else if (ms) {
      const previousPlaylist = io.loadPrevious(outputPath, cli.chainBase);
      const playlist = writeMultiSeason({
        ms, outputPath, seriesTitle, posterUrl, stations,
        trackName, trackReferer: firstEpUrl,
      });
      carryOverFetchedSkips({ playlist, seasons: ms.plan.map((p) => p.seasonNum), previous: previousPlaylist });
      io.stampPlaylist(playlist, tmdbShow, false);
      fs.writeFileSync(outputPath, JSON.stringify(playlist, null, 4), 'utf-8');
      console.log(`\n📁 บันทึกไฟล์: ${outputPath}`);
      io.updateIndex({
        indexPath: INDEX_PATH, githubRawBase: GITHUB_RAW_BASE,
        seriesTitle, posterUrl, filename: outputFile, upsert: true,
        releaseDate: playlist.release_date || '',
        updatedAt: playlist.updated_at,
        seasonCount: playlist.season_count ?? null,
        completion: playlist.completion ?? null,
      });
    } else {
      const previousPlaylist = io.loadPrevious(outputPath, cli.chainBase);
      const playlist = io.buildOrMergePlaylist({
        outputPath, seriesTitle, posterUrl, seasonPosterUrl, stations,
        trackName, trackReferer: firstEpUrl, tmdbSeasonName,
        seasonName, seasonNum, epOffset, splitEps: resolvedSplitEps,
      });
      io.markSeasonTrackComplete({ playlist, seasonName, trackName, tmdbEpCount: tmdbEpisodes.length });
      if (seasonAirDate) {
        const targetSeasonName = seasonName || 'Season 1';
        const affectedSeason = (playlist.groups || []).find((g) => utils.matchesSeasonName(g.name, targetSeasonName));
        if (affectedSeason) affectedSeason.release_date = seasonAirDate;
      }
      carryOverFetchedSkips({ playlist, seasons: [seasonName], previous: previousPlaylist });
      io.stampPlaylist(playlist, tmdbShow, false);
      fs.writeFileSync(outputPath, JSON.stringify(playlist, null, 4), 'utf-8');
      console.log(`\n📁 บันทึกไฟล์: ${outputPath}`);
      io.updateIndex({
        indexPath: INDEX_PATH, githubRawBase: GITHUB_RAW_BASE,
        seriesTitle, posterUrl, filename: outputFile, upsert: true,
        releaseDate: playlist.release_date || '',
        updatedAt: playlist.updated_at,
        seasonCount: playlist.season_count ?? null,
        completion: playlist.completion ?? null,
      });
    }

    console.log('\n🎉 เสร็จสิ้น!');
    console.log(`   ไฟล์: ${outputFile}`);
    console.log(`   ${isMovie ? 'ประเภท: Movie' : `จำนวนตอน: ${stations.length}`}`);
  } catch (err) {
    console.error(`\n❌ Error: ${err.message}`);
    if (process.env.DEBUG) console.error(err.stack);
    process.exit(1);
  }
}

main();
