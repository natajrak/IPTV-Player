#!/usr/bin/env node
/**
 * fetch-indy-anime.js
 * สร้าง / อัปเดต playlist JSON จาก indy-anime.net พร้อม metadata จาก TMDB
 *
 * ─── Flags ───────────────────────────────────────────────────────────────
 *   <url>              URL หน้ารายการบน indy-anime.net (จำเป็น ยกเว้นใช้ --update-meta)
 *   --track=th|subth  th = พากย์ไทย, subth = ซับไทย (default: subth)
 *   --season=N        ระบุ season ที่จะ fetch หรืออัปเดต (default: 1)
 *   --output=FILE     ชื่อไฟล์ผลลัพธ์ใน playlist/anime/series/
 *   --tmdb-key=KEY    TMDB API key (อ่านจาก .env อัตโนมัติ)
 *   --tmdb-id=N       ระบุ TMDB TV ID ตรงๆ
 *   --update-meta[=poster|cover|title]
 *                     อัปเดต metadata จาก TMDB โดยไม่ fetch stream URLs ใหม่
 *   --no-touch        skip current-time stamping (deterministic rollup จาก children)
 *   --type=KIND       anime-series | anime-movie | movie | series | av
 *   --split-eps=N,M:k TMDB ตอน N ถูกเว็บแบ่งเป็น 2 ตอน (M:k = แบ่ง k ตอน)
 *                     ใช้เมื่อ source เรียงตอนครบตั้งแต่ตอนแรก — เลขตอนจะถูก map แบบ
 *                     เรียงลำดับแทนการอ่านเลขจากชื่อตอนฝั่งเว็บ
 *   --multi-season    เว็บรวมทุก season เป็นลิสต์เดียว → แบ่งลง season ตาม TMDB
 *                     ใช้เมื่อผลรวม episode_count ตรงกับจำนวนตอน source เป๊ะ
 *                     เลขตอนตาม episode_number ของ TMDB (ปกติเริ่ม 1 ใหม่ทุก season)
 *   --season-map=A,B  ระบุจำนวนตอนของแต่ละ season เอง (เมื่อ auto ไม่ลงตัว)
 *   --auto-split      ตรวจจับตอนพิเศษเองจาก runtime ของ TMDB — ใช้เมื่อจำนวนตอน
 *                     ลงตัวเป๊ะเท่านั้น (ถ้าใส่ --split-eps เองจะใช้ค่าที่ใส่)
 *   --only-new        ใช้ stream URL เดิมของตอนที่มีในไฟล์อยู่แล้ว ดึงใหม่เฉพาะตอนใหม่ (series)
 *   --abs-episodes    เลขตอนบนเว็บเป็นเลขรวมทั้งเรื่อง → แบ่งลง season ตามช่วงสะสมของ TMDB (lib/abs-episodes.js)
 *
 * ─── หมายเหตุ ────────────────────────────────────────────────────────────
 *   - Stream หลัก: server 👑 (MP4 ตรง) https://sv2.team-indy.net/video/{HASH}/video.mp4
 *     อ่าน URL จากหน้า embed ของปุ่ม server 👑 (/server2/{HASH}/) แล้วเช็คว่าใช้ได้ก่อน
 *   - Fallback: HLS https://hls.animeindy.com:8443/vid/{HASH}/video.mp4/playlist.m3u8
 *     (แหล่งเดียวกับ Server 1/2 บนเว็บ — บางตอนไฟล์ HLS ถูกลบ 404 แต่ MP4 ยังอยู่)
 *   - ไม่ต้องใช้ proxy (ทั้งสองแหล่งเปิด CORS)
 *   - Shared logic อยู่ใน tools/lib/ (env, utils, tmdb, playlist-io, update-meta)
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
const { buildEpisodeMap, applyMeasuredSplit } = require('./lib/episode-map');
const { prepareMultiSeason, episodeAt, writeMultiSeason } = require('./lib/season-map');
const { carryOverFetchedSkips } = require('./lib/skip-times');
const { createStreamReuse } = require('./lib/stream-reuse');
const absMode = require('./lib/abs-episodes');

loadEnv(__dirname);

const cli = parseArgs();
let { seriesUrl, tmdbKey, customOutput, mainSlugArg, idPrefixArg,
      trackName, isDubbedTrack, seasonNum, seasonName,
      updateMeta, updateMetaMode, noTouch, forceTmdbId, tmdbSeasonNum,
      epOffset, splitEps, autoSplit, seasonMap, multiSeason, absEpisodes, typeArg, filterTrack, onlyNew } = cli;
const epOffsetArg = cli.get('--ep-offset');

if (!seriesUrl && !updateMeta) {
  console.error('Usage: node fetch-indy-anime.js <url> [--track=th|subth] [--season=N] [--output=FILE]');
  console.error('       node fetch-indy-anime.js --update-meta[=poster|cover|title] [--season=N] [--track=th|subth] --output=FILE.txt');
  process.exit(1);
}

const { isMovie, playlistDir: PLAYLIST_DIR, indexPath: INDEX_PATH, githubRawBase: GITHUB_RAW_BASE } =
  makePaths({ typeArg, scriptDir: __dirname });

const REFERER = 'https://indy-anime.net/';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
  'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Referer': REFERER,
};

// ───── Source-specific: fetch HTML ─────
async function fetchHtml(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

/** hostname ไม่มี www — หน้ารายการมีลิงก์โฆษณาไปเว็บอื่นที่มี /watch/ เหมือนกัน (เช่น anime-no1.com) */
function hostOf(u, base) {
  try {
    return new URL(u, base).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

// ───── Source-specific: parse series page → episode list ─────
async function parseSeriesPage(url) {
  console.log(`\n📄 กำลัง fetch หน้ารายการ: ${url}`);
  const html = await fetchHtml(url);
  const $ = cheerio.load(html);

  const title = $('h1').first().text().trim()
    || $('.entry-title').first().text().trim()
    || $('title').text().replace(/\s*[-|].*$/, '').trim();

  const posterImg = $('.poster img, .thumb img, .series-thumbnail img').attr('src')
    || $('article img').first().attr('src')
    || '';

  const seen = new Set();
  let episodes = [];
  const pageHost = hostOf(url);

  $("a[href*='/watch/']").each((_, el) => {
    const epUrl = $(el).attr('href');
    if (!epUrl || seen.has(epUrl)) return;
    if (hostOf(epUrl, url) !== pageHost) return;
    seen.add(epUrl);

    const thumb = $(el).find('img').attr('src') || '';
    const epTitle = $(el).text().trim();

    const decodedUrl = decodeURIComponent(epUrl);
    let slug = '';
    let sortKey = 9000;
    let epLabel = '';

    // เลขที่เว็บแสดง (<span.prefix_ep>ตอนที่</span><span.ep-num>18</span>) — slug ใน URL เชื่อไม่ได้ (ep-1h0du40, ep-2-1h32a40)
    const shownPrefix = $(el).find('.prefix_ep').text().trim();
    const shownNum = $(el).find('.ep-num').text().trim();
    if (shownPrefix === 'ตอนที่' && /^\d+(?:\.\d+)?$/.test(shownNum)) slug = shownNum;
    else if (/^OVA$/i.test(shownPrefix) && /^\d*$/.test(shownNum)) slug = `ova${shownNum}`;

    if (!slug) {
      const urlMatch = decodedUrl.match(/(?:episode|ep)[-–](\d+)/i)
        || decodedUrl.match(/(?:episode|ep)[-–](ova\d*|sp\d*)\b/i)
        || decodedUrl.match(/ตอนที่[-–](\d+)/);
      if (urlMatch) slug = urlMatch[1];
    }

    if (!slug) {
      const textNum = epTitle.match(/ตอนที่\s*([\d.]+)/i) || epTitle.match(/episode\s*(\d+)/i);
      if (textNum) slug = textNum[1];
    }

    if (!slug) {
      const trailingNum = decodedUrl.match(/[-–](\d+)\/?(?:\?.*)?$/);
      if (trailingNum) slug = trailingNum[1];
    }

    if (/^ova(\d*)/i.test(slug)) {
      const ovaNum = parseInt(slug.match(/\d+/)?.[0] || '1');
      sortKey = 9000 + ovaNum;
      epLabel = `OVA${ovaNum > 1 ? ' ' + ovaNum : ''}`;
    } else if (/^sp(\d*)/i.test(slug)) {
      const spNum = parseInt(slug.match(/\d+/)?.[0] || '1');
      sortKey = 9500 + spNum;
      epLabel = `SP${spNum > 1 ? ' ' + spNum : ''}`;
    } else if (/^[\d.]+$/.test(slug)) {
      const num = parseFloat(slug);
      if (Number.isInteger(num)) {
        const textMatch = epTitle.match(/ตอนที่\s*([\d.]+)/);
        if (textMatch && textMatch[1].includes('.')) {
          sortKey = parseFloat(textMatch[1]);
          epLabel = textMatch[1];
        } else {
          sortKey = num;
          epLabel = String(num);
        }
      } else {
        sortKey = num;
        epLabel = String(num);
      }
    } else if (slug) {
      epLabel = slug;
    } else {
      epLabel = String(episodes.length + 1);
      sortKey = episodes.length + 1;
    }

    const isSpecial = /^(?:ova|sp)/i.test(slug) || utils.isSpecialEpisode(shownPrefix);
    episodes.push({ url: epUrl, thumb, epTitle, sortKey, epLabel, isSpecial });
  });

  episodes = utils.dropSpecialEpisodes(episodes);
  episodes.sort((a, b) => a.sortKey - b.sortKey);
  console.log(`✅ พบ: "${title}" — ${episodes.length} ตอน`);
  return { title, posterImg, episodes };
}

// ───── Source-specific: extract stream URL from episode page ─────
/**
 * server 👑 (MP4) ก่อน → ใช้ไม่ได้ค่อย fallback HLS — ทุกลิงก์เช็คว่าเล่นได้จริงก่อนคืนค่า
 * ใช้ไม่ได้ทั้งคู่ → throw (ผู้เรียกใส่ลิงก์หน้าตอนแทน แล้ว --only-new จะลองใหม่รอบหน้า)
 */
async function getStreamUrl(epPageUrl) {
  const html = await fetchHtml(epPageUrl);
  const $ = cheerio.load(html);

  const mp4 = await getCrownServerMp4($);
  if (mp4) return mp4;

  const hls = findHlsUrl($, html);
  if (hls && await isHlsAlive(hls)) {
    process.stdout.write(' 🔁 server 👑 ใช้ไม่ได้ → HLS');
    return hls;
  }
  throw new Error(hls ? 'server 👑 และ HLS ใช้ไม่ได้ทั้งคู่' : `ไม่พบ stream ใน ${epPageUrl}`);
}

/** URL MP4 จากหน้า embed ของปุ่ม server 👑 (data-id ชี้ /server2/{HASH}/) — null ถ้าไม่มี/ใช้ไม่ได้ */
async function getCrownServerMp4($) {
  const embedUrl = $('.server-item [data-id*="/server2/"]').attr('data-id') || '';
  if (!embedUrl) return null;
  try {
    const embedHtml = await fetchHtml(embedUrl);
    const mp4 = (embedHtml.match(/https?:\/\/[^"'\s]+\.mp4(?:\?[^"'\s]*)?(?=["'\s]|$)/i) || [])[0];
    return mp4 && await isMp4Alive(mp4) ? mp4 : null;
  } catch {
    return null;
  }
}

/** HLS จาก iframe/script ของหน้าตอน (แหล่งเดียวกับ Server 1/2) */
function findHlsUrl($, html) {
  const iframeSrc = $("iframe[src*='team-indy.net/embed'], iframe[src*='indy-anime.net/embed']").attr('src') || '';
  const hashFromIframe = (iframeSrc.match(/\/embed\/([a-zA-Z0-9]+)\//i) || [])[1];
  if (hashFromIframe) return buildStreamUrl(hashFromIframe);

  const scriptContent = $('script:not([src])').map((_, el) => $(el).html()).get().join('\n');
  const hashFromScript = (scriptContent.match(/\/vid\/([a-zA-Z0-9]+)\/video\.mp4/i) || [])[1]
    || (scriptContent.match(/embed\/([a-zA-Z0-9]+)\//i) || [])[1];
  if (hashFromScript) return buildStreamUrl(hashFromScript);

  const directMatch = html.match(/https?:\/\/hls\.animeindy\.com[^"'\s]+playlist\.m3u8/i);
  return directMatch ? directMatch[0] : null;
}

async function isHlsAlive(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': HEADERS['User-Agent'] } });
    return res.ok && (await res.text()).trimStart().startsWith('#EXTM3U');
  } catch {
    return false;
  }
}

/** ขอแค่ 2 byte แรก — ไฟล์เต็มหลายร้อย MB */
async function isMp4Alive(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': HEADERS['User-Agent'], Range: 'bytes=0-1' } });
    const type = res.headers.get('content-type') || '';
    await res.body?.cancel();
    return (res.status === 206 || res.status === 200) && /video|octet-stream/i.test(type);
  } catch {
    return false;
  }
}

function buildStreamUrl(hash) {
  return `https://hls.animeindy.com:8443/vid/${hash}/video.mp4/playlist.m3u8`;
}

// ───── Main ─────
async function main() {
  if (updateMeta) {
    await runUpdateMeta({
      playlistDir: PLAYLIST_DIR,
      indexPath: INDEX_PATH,
      githubRawBase: GITHUB_RAW_BASE,
      isMovie,
      tmdbKey,
      customOutput,
      seasonName,
      filterTrack,
      updateMetaMode,
      forceTmdbId,
      noTouch,
    });
    return;
  }

  try {
    const absFlagError = absMode.checkAbsFlags({ absEpisodes, hasFlag: cli.hasFlag, isMovie });
    if (absFlagError) throw new Error(absFlagError);

    const urls = seriesUrl.split(',').map((u) => u.trim()).filter(Boolean);
    const isMultiUrl = urls.length > 1;
    let rawTitle = '', rawPoster = '';
    let episodes = [];

    for (let ui = 0; ui < urls.length; ui++) {
      if (isMultiUrl) console.log(`\n📡 Fetch part ${ui + 1}/${urls.length}: ${urls[ui]}`);
      const result = await parseSeriesPage(urls[ui]);
      if (ui === 0) { rawTitle = result.title; rawPoster = result.posterImg; }

      for (const ep of result.episodes) ep.pageUrl = urls[ui];
      if (!absEpisodes) utils.continueLabelNumbering(episodes, result.episodes);
      episodes.push(...result.episodes);
      if (isMultiUrl) console.log(`  ✅ พบ ${result.episodes.length} ตอน (รวม ${episodes.length})`);
    }

    if (isMultiUrl && !epOffsetArg) epOffset = 0;

    if (episodes.length === 0) {
      console.error('❌ ไม่พบ episode ใดเลย ตรวจสอบ URL อีกครั้ง');
      process.exit(1);
    }

    let seriesTitle = rawTitle;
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
          tmdbResult = await tmdb.searchTmdbMovie(rawTitle, tmdbKey);
        }
        if (tmdbResult) {
          const tmdbEnName = tmdbResult.title || rawTitle;
          const tmdbThName = await tmdb.getTmdbMovieNameTh(tmdbResult.id, tmdbKey);
          const tmdbName   = utils.formatSeriesTitle(tmdbEnName, tmdbThName);
          const tmdbPoster = tmdbResult.poster_path
            ? `${tmdb.TMDB_IMG}${tmdbResult.poster_path}`
            : rawPoster;
          console.log(`✅ พบใน TMDB: "${tmdbName}" (ID: ${tmdbResult.id})`);
          tmdbShow    = tmdbResult;
          seriesTitle = tmdbName;
          posterUrl   = tmdbPoster;
        } else {
          console.warn('⚠️  ไม่พบใน TMDB ใช้ข้อมูลจาก indy-anime แทน');
        }
      } else {
        if (forceTmdbId) {
          console.log(`\n🎬 ใช้ TMDB ID ที่ระบุ: ${forceTmdbId}`);
          tmdbResult = await tmdb.getTmdbShow(forceTmdbId, tmdbKey, 'en-US');
        } else {
          console.log('\n🎬 กำลัง search TMDB...');
          tmdbResult = await tmdb.searchTmdbTv(rawTitle, tmdbKey);
        }
        if (tmdbResult) {
          const tmdbEnName = tmdbResult.name || rawTitle;
          const tmdbThName = await tmdb.getTmdbShowNameTh(tmdbResult.id, tmdbKey);
          const tmdbName   = utils.formatSeriesTitle(tmdbEnName, tmdbThName);
          const tmdbPoster = tmdbResult.poster_path
            ? `${tmdb.TMDB_IMG}${tmdbResult.poster_path}`
            : rawPoster;
          console.log(`✅ พบใน TMDB: "${tmdbName}" (ID: ${tmdbResult.id})`);
          tmdbShow        = tmdbResult;
          seriesTitle     = tmdbName;
          posterUrl       = tmdbPoster;
          seasonPosterUrl = tmdbPoster;

          const lookupSeason = tmdbSeasonNum || seasonNum || 1;
          if (tmdbSeasonNum && tmdbSeasonNum !== (seasonNum || 1)) {
            console.log(`📌 TMDB Season override: playlist Season ${seasonNum || 1} → TMDB Season ${tmdbSeasonNum}`);
          }
          if (epOffset > 0) {
            console.log(`📌 Episode offset: +${epOffset} (source ep 1 → TMDB ep ${epOffset + 1})`);
          }

          const biData = await tmdb.getTmdbSeasonBilingual(tmdbResult.id, tmdbKey, lookupSeason);
          tmdbEpisodes    = isDubbedTrack ? biData.thEpisodes : biData.enEpisodes;
          if (biData.poster) seasonPosterUrl = biData.poster;
          tmdbSeasonName  = biData.seasonName;
          seasonAirDate   = biData.air_date || '';
          console.log(`✅ ดึงข้อมูล ${tmdbEpisodes.length} ตอน (Season ${lookupSeason}, ${isDubbedTrack ? 'th-TH w/ EN fallback' : 'en-US'}) จาก TMDB`);
          console.log(`✅ poster: show-level=${posterUrl !== rawPoster} season-specific=${seasonPosterUrl !== posterUrl}`);
        } else {
          console.warn('⚠️  ไม่พบใน TMDB ใช้ข้อมูลจาก indy-anime แทน');
        }
      }
    }

    const abs = absEpisodes ? absMode.assignEpisodes({ episodes, tmdbShow }) : null;
    const absData = abs
      ? await absMode.loadSeasonData({ ...abs, tmdbShow, tmdbKey, isDubbedTrack, posterUrl })
      : null;
    if (abs) {
      episodes = abs.items.map((it) => it.ep);
      if (cli.hasFlag('--season')) console.log('ℹ️  --abs-episodes: ไม่ใช้ --season (season มาจากเลขตอนรวม)');
    }

    const ms = abs ? null : await prepareMultiSeason({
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

    // --split-eps ยืนยันว่า source เรียงตอนครบตั้งแต่ตอนแรก → map แบบเรียงลำดับตาม index
    // ไม่มี flag → คงพฤติกรรมเดิม (อ่านเลขตอนจากชื่อฝั่งเว็บ รองรับ list ที่มีช่องว่าง)
    let resolvedSplitEps = splitEps;
    const epMap = resolvedSplitEps ? buildEpisodeMap({ sourceCount: episodes.length, epOffset, splitEps: resolvedSplitEps }) : null;

    const slug = customOutput || utils.slugify(seriesTitle.replace(/\[.*?\]/g, '').replace(/\(.*?\)/g, '').trim());
    const slugFile = slug.endsWith('.txt') ? slug : `${slug}.txt`;
    const resolvedIdPrefix = idPrefixArg || String(tmdbShow?.id || '');
    const outputFile = resolvedIdPrefix ? `${resolvedIdPrefix}-${slugFile}` : slugFile;
    const outputPath = path.resolve(PLAYLIST_DIR, outputFile);
    const absFileError = absMode.checkAbsFile({ absEpisodes, outputPath });
    if (absFileError) throw new Error(absFileError);

    const reuse = createStreamReuse({
      enabled: onlyNew && !isMovie, previous: io.loadPrevious(outputPath, cli.chainBase), chainBase: !!cli.chainBase,
      trackName, sourceUrl: seriesUrl, seasonName, seasonNum, epOffset: ms ? 0 : epOffset,
    });

    console.log(`\n🔗 กำลัง fetch stream URLs (${episodes.length} ตอน)...`);
    const stations = [];

    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      const epLabel = ep.epLabel || String(i + 1);
      const epNumInt = parseInt(epLabel);
      process.stdout.write(`  ตอน ${epLabel}/${episodes.length}...`);

      let tmdbEpNum, label, tmdbEp;
      if (abs) {
        ({ label, tmdbEp } = absMode.tmdbEpisodeOf(absData.get(abs.items[i].seasonNum), abs.items[i].abs));
      } else if (ms) {
        ({ label, tmdbEp } = episodeAt(ms, i));
      } else if (epMap) {
        ({ epNum: tmdbEpNum, label } = epMap[i]);
        tmdbEp = tmdbEpisodes.find((e) => e.episode_number === tmdbEpNum) || tmdbEpisodes[tmdbEpNum - 1];
      } else {
        tmdbEpNum = !isNaN(epNumInt) ? epNumInt + epOffset : NaN;
        label = utils.offsetEpisodeLabel(epLabel, epOffset);
        tmdbEp = !isNaN(tmdbEpNum)
          ? (tmdbEpisodes.find((e) => e.episode_number === tmdbEpNum) || tmdbEpisodes[i + epOffset])
          : null;
      }

      const epSeason = abs ? abs.items[i].seasonNum : ms ? ms.assign[i].seasonNum : null;
      const old = reuse.find(label, { notUrls: [ep.url], season: epSeason ? `Season ${epSeason}` : null });
      let streamUrl = old?.url || null;
      if (old) {
        process.stdout.write(' ♻️  ใช้ลิงก์เดิม');
      } else {
        try {
          streamUrl = await getStreamUrl(ep.url);
          process.stdout.write(`  URL: ${streamUrl}`);
        } catch (err) {
          console.warn(` ⚠️  ${err.message}`);
        }
      }

      const epTitle = tmdbEp?.name || '';
      const epThumb = tmdbEp?.still_path
        ? `${tmdb.TMDB_IMG}${tmdbEp.still_path}`
        : ep.thumb || '';

      const stationName = utils.buildStationName(label, epTitle, isDubbedTrack);

      stations.push({
        name: stationName,
        ...(epThumb && { image: epThumb }),
        url: streamUrl || ep.url,
        referer: REFERER,
        release_date: tmdbEp?.air_date || '',
      });

      console.log(' ✅');
      if (!old && i < episodes.length - 1) await utils.sleep(600);
    }
    reuse.summary();

    if (autoSplit && !splitEps && !isMovie && !ms && !abs) {
      resolvedSplitEps = await applyMeasuredSplit({ stations, tmdbEpisodes, epOffset, isDubbedTrack });
    }

    if (isMovie) {
      const s = stations[0];
      if (!s) { console.error('❌ ไม่พบ stream URL'); process.exit(1); }

      const partSeason = seasonNum || 1;
      const partPlaylist = io.buildPartFile({
        stationImage: tmdb.tmdbBackdropUrl(tmdbShow),
        outputPath, season: partSeason, posterUrl,
        trackName, streamUrl: s.url, sourceUrl: seriesUrl,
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
    } else if (abs) {
      const previousPlaylist = io.loadPrevious(outputPath, cli.chainBase);
      if (!stations.length) throw new Error('--abs-episodes: ไม่มีตอนที่ลง season ของ TMDB ได้เลย');
      const playlist = absMode.writeAbsEpisodes({
        items: abs.items, stations, data: absData, outputPath, seriesTitle, posterUrl, trackName,
      });
      carryOverFetchedSkips({ playlist, seasons: [...absData.keys()], previous: previousPlaylist });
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
    } else if (ms) {
      const previousPlaylist = io.loadPrevious(outputPath, cli.chainBase);
      const playlist = writeMultiSeason({
        ms, outputPath, seriesTitle, posterUrl, stations,
        trackName, trackReferer: seriesUrl,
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
        trackName, trackReferer: seriesUrl, tmdbSeasonName,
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
    process.exit(1);
  }
}

main();
