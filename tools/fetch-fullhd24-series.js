#!/usr/bin/env node
/**
 * fetch-fullhd24-series.js
 * สร้าง / อัปเดต playlist JSON (series) จาก fullhd-24.com พร้อม metadata จาก TMDB
 * Stream ผ่าน zmdb.net → resolver "zmdb" บน Cloudflare Worker (chain เดียวกับ fetch-fullhd24.js ฝั่งหนัง)
 *
 * ─── โครงสร้างเว็บ ───────────────────────────────────────────────────────
 *   - หน้าซีรีส์: script มี `const MAIN_VIDEO_URL = 'https://zmdb.net/embed?id={id}&type=tv'`
 *     (id ของ zmdb ตรงกับ TMDB TV ID ของเรื่องนั้น)
 *   - zmdb.net API (เรียกจาก Node ได้ตรง ไม่เช็ค referer):
 *       GET /api/embed/bootstrap?id=&type=tv  → { linkToken, content: { seasons[{ seasonNumber, episodes[{ episodeNumber, title, hasLinks }] }] } }
 *       GET /api/embed/links?id=&type=tv&season=S&episode=E  (Bearer linkToken)
 *           → playerEmbedLinks[{ language: "พากย์ไทย"|"ซับไทย", qualityLabel, embedUrl }]
 *             embedUrl = https://stream037.com/play/{24hex}?audio=tha|eng&subtitle=...
 *       GET /api/video/{24hex}                 → { data: { hlsUrl, availableQualities } }
 *   - ลิงก์ พากย์ไทย กับ ซับไทย ของตอนเดียวกันชี้ asset เดียวกัน: master มี audio ไทย (DEFAULT) + อังกฤษ
 *     และ subtitle .vtt หลายภาษา → player เลือก audio/subtitle ตามชื่อ track เอง (getStationTrackMode ใน app.js)
 *     ซับไทย รับเมื่อ master มี TYPE=SUBTITLES ภาษาไทย และมี audio ที่ไม่ใช่ไทย
 *   - token ในพาธ master หมดอายุภายในวัน → playlist ไม่เก็บ master แต่เก็บ
 *       https://zmdb.net/embed?id={id}&type=tv&season=S&episode=E[&lang=sub] + resolver: "zmdb"
 *     แล้ว player ขอ master สดจาก worker ตอนเล่น (worker ส่ง season/episode ต่อให้ API)
 *   - script ยังวิ่ง chain จนถึง master ทุกตอนตอน fetch เพื่อยืนยันว่ามี track ที่ขอและเล่นได้
 *
 * ─── Flags ───────────────────────────────────────────────────────────────
 *   <url>              URL หน้าซีรีส์ fullhd-24.com/{slug}/
 *   --track=th|subth   th = พากย์ไทย (default), subth = ซับไทย
 *   --season=N         season บนเว็บ (ตรงกับ TMDB) default: 1
 *   --output=FILE      ชื่อไฟล์ผลลัพธ์ใน playlist/series/
 *   --tmdb-id=N        ระบุ TMDB TV ID ตรงๆ (default: ใช้ id ของ zmdb)
 *   --update-meta[=poster|cover|title]
 *   --only-new         ข้ามการตรวจ stream ของตอนที่มีในไฟล์อยู่แล้ว ตรวจเฉพาะตอนใหม่ (URL ที่เก็บเหมือนเดิม)
 *   --type=KIND        default: series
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
const { carryOverFetchedSkips } = require('./lib/skip-times');
const { createStreamReuse } = require('./lib/stream-reuse');

loadEnv(__dirname);

const cli = parseArgs();
const { seriesUrl, tmdbKey, customOutput, idPrefixArg, trackArg, seasonNum, seasonName,
        updateMeta, updateMetaMode, noTouch, forceTmdbId, typeArg, filterTrack, onlyNew } = cli;
const trackName = utils.TRACK_MAP[trackArg] || trackArg || 'พากย์ไทย';
const isDubbedTrack = trackName === 'พากย์ไทย';
const isSubTrack = trackName === 'ซับไทย';

if (!seriesUrl && !updateMeta) {
  console.error('Usage: node fetch-fullhd24-series.js <url> [--track=th|subth] [--season=N] [--output=FILE] [--tmdb-id=N] [--only-new]');
  console.error('       node fetch-fullhd24-series.js --update-meta[=poster|cover|title] --output=FILE.txt');
  process.exit(1);
}

const SITE_ORIGIN = 'https://fullhd-24.com';
const ZMDB_ORIGIN = 'https://zmdb.net';
const ZMDB_REFERER = `${ZMDB_ORIGIN}/`;
const RESOLVER_NAME = 'zmdb';
const PLAY_ID_RE = /\/play\/([a-f0-9]{24})(?:[/?]|$)/i;
/** TMDB ชื่อตอนภาษาไทยบางเรื่องมี Unicode bidi isolate (U+2066–2069) ติดมา — ตัดออกไม่ให้เพี้ยนเวลาแสดง */
const BIDI_CONTROL_CHARS = /[⁦-⁩‎‏]/g;

const BASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
};

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers: { ...BASE_HEADERS, Referer: ZMDB_REFERER, ...headers }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

/** หน้าซีรีส์ → zmdb id + ชื่อเรื่องจากหน้า */
async function parsePage(url) {
  console.log(`\n📄 กำลัง fetch หน้า: ${url}`);
  const res = await fetch(url, { headers: { ...BASE_HEADERS, Referer: `${SITE_ORIGIN}/` } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const html = await res.text();
  const m = html.match(/MAIN_VIDEO_URL\s*=\s*['"]([^'"]+)['"]/);
  if (!m) throw new Error('ไม่พบ MAIN_VIDEO_URL ในหน้า — ไม่ใช่หน้าเรื่องของ fullhd-24.com');
  const embed = new URL(m[1]);
  const embedId = embed.searchParams.get('id');
  const embedType = embed.searchParams.get('type') || 'movie';
  if (!/(^|\.)zmdb\.net$/i.test(embed.hostname) || !embedId) throw new Error(`รูปแบบ player ไม่รู้จัก: ${m[1]}`);
  if (embedType !== 'tv') throw new Error(`หน้านี้เป็น ${embedType} — script นี้รองรับเฉพาะ series (ใช้ fetch-fullhd24.js สำหรับหนัง)`);

  const $ = cheerio.load(html);
  const rawTitle = ($('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text())
    .replace(/^ดู(ซีรีส์|ซีรี่ส์|ซีรี่ย์|หนัง)(ออนไลน์)?\s*/, '')
    .replace(/\s*\(\d{4}\).*$/, '')
    .replace(/\s*(พากย์ไทย|ซับไทย).*$/, '')
    .trim();
  console.log(`✅ พบ: "${rawTitle}" — zmdb id ${embedId}`);
  return { embedId, embedOrigin: embed.origin, rawTitle };
}

/** URL ที่เก็บใน playlist ให้ resolver "zmdb" ใช้ */
function resolverUrl(embedOrigin, embedId, season, epNum) {
  const q = new URLSearchParams({ id: embedId, type: 'tv', season: String(season), episode: String(epNum) });
  return `${embedOrigin}/embed?${q}${isSubTrack ? '&lang=sub' : ''}`;
}

// ───── zmdb chain (ตรวจตอน fetch — logic เดียวกับ resolver "zmdb" ใน worker) ─────

/** @returns {Promise<{ linkToken: string, episodes: Array<{ epNum: number, title: string, hasLinks: boolean }> }>} */
async function getSeasonEpisodes(embedId, season) {
  const boot = await fetchJson(`${ZMDB_ORIGIN}/api/embed/bootstrap?id=${encodeURIComponent(embedId)}&type=tv`);
  if (!boot?.success || !boot.linkToken) throw new Error(`bootstrap ไม่สำเร็จ: ${boot?.error || 'ไม่มี linkToken'}`);
  const seasons = boot.content?.seasons || [];
  const found = seasons.find((s) => Number(s.seasonNumber) === season);
  if (!found) {
    const have = seasons.map((s) => s.seasonNumber).join(', ') || 'ไม่มี';
    throw new Error(`เว็บไม่มี season ${season} (มี: ${have})`);
  }
  const episodes = (found.episodes || [])
    .map((e) => ({ epNum: Number(e.episodeNumber), title: String(e.title || '').trim(), hasLinks: e.hasLinks !== false }))
    .filter((e) => Number.isFinite(e.epNum))
    .sort((a, b) => a.epNum - b.epNum);
  return { linkToken: boot.linkToken, episodes };
}

/** links (ตามตอน) → เลือกลิงก์ตาม track → /api/video → ยืนยัน master เปิดได้และมี track ที่ขอ */
async function verifyEpisodeStream(embedId, season, epNum, linkToken) {
  const q = `id=${encodeURIComponent(embedId)}&type=tv&season=${season}&episode=${epNum}`;
  const links = await fetchJson(`${ZMDB_ORIGIN}/api/embed/links?${q}`, { Authorization: `Bearer ${linkToken}` });
  if (!links?.success || !Array.isArray(links.playerEmbedLinks)) throw new Error(`links ไม่สำเร็จ: ${links?.error || 'ไม่มี playerEmbedLinks'}`);
  const have = links.playerEmbedLinks.map((l) => `${l.language} ${l.qualityLabel}`).join(', ');
  const link = links.playerEmbedLinks.find((l) => l.language === trackName && l.embedUrl);
  if (!link) throw new Error(`เว็บไม่มี ${trackName} (มี: ${have || 'ไม่มีลิงก์'})`);
  const playId = (link.embedUrl.match(PLAY_ID_RE) || [])[1];
  if (!playId) throw new Error(`รูปแบบ embedUrl ไม่รู้จัก: ${link.embedUrl}`);

  const video = await fetchJson(`${ZMDB_ORIGIN}/api/video/${playId}`);
  const master = video?.data?.hlsUrl;
  if (!video?.success || !master) throw new Error(`video ไม่สำเร็จ: ${video?.error || 'ไม่มี hlsUrl'}`);

  const check = await fetch(master, { headers: BASE_HEADERS, signal: AbortSignal.timeout(15000) });
  const text = check.ok ? await check.text() : '';
  if (!text.startsWith('#EXTM3U')) throw new Error(`master เปิดไม่ได้ (HTTP ${check.status})`);
  const heights = [...text.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((h) => Number(h[1]));
  const audioGroups = /#EXT-X-MEDIA:TYPE=AUDIO/.test(text);
  if (audioGroups) {
    if (isSubTrack) {
      if (!/#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]*LANGUAGE="th"/.test(text)) throw new Error('master ไม่มี subtitle track ภาษาไทย');
      if (!/#EXT-X-MEDIA:TYPE=AUDIO(?![^\n]*LANGUAGE="th")/.test(text)) throw new Error('master ไม่มีเสียงต้นฉบับ (มีแต่เสียงไทย)');
    } else if (!/#EXT-X-MEDIA:TYPE=AUDIO[^\n]*LANGUAGE="th"[^\n]*DEFAULT=YES/.test(text)) {
      throw new Error('master ไม่มี audio ไทยเป็น DEFAULT');
    }
  } else if (!/#EXT-X-STREAM-INF:[^\n]*CODECS="[^"]*mp4a/.test(text)) {
    throw new Error('master ไม่มี audio ทั้งแบบแยก track และแบบฝังใน video');
  }
  return { quality: `${Math.max(0, ...heights)}p`, label: link.qualityLabel || '' };
}

// ───── Main ─────
async function main() {
  const paths = makePaths({ typeArg, scriptDir: __dirname, defaultType: 'series' });
  const { isMovie, playlistDir: PLAYLIST_DIR, indexPath: INDEX_PATH, githubRawBase: GITHUB_RAW_BASE } = paths;
  if (isMovie) throw new Error('script นี้รองรับเฉพาะ series (--type=series)');

  if (updateMeta) {
    await runUpdateMeta({
      playlistDir: PLAYLIST_DIR, indexPath: INDEX_PATH, githubRawBase: GITHUB_RAW_BASE,
      isMovie: false, tmdbKey, customOutput, seasonName, filterTrack,
      updateMetaMode, forceTmdbId, noTouch,
    });
    return;
  }
  if (trackArg && !isDubbedTrack && !isSubTrack) {
    throw new Error(`fetch-fullhd24-series.js ไม่รู้จัก --track=${trackArg} (ใช้ th หรือ subth)`);
  }

  const page = await parsePage(seriesUrl);
  const season = seasonNum || 1;
  const { linkToken, episodes } = await getSeasonEpisodes(page.embedId, season);
  if (episodes.length === 0) throw new Error(`season ${season} ไม่มีตอน`);
  console.log(`✅ season ${season}: ${episodes.length} ตอน — track: ${trackName}`);

  let seriesTitle = page.rawTitle;
  let posterUrl = '';
  let seasonPosterUrl = '';
  let tmdbEpisodes = [];
  let tmdbSeasonName = null;
  let tmdbShow = null;
  let seasonAirDate = '';

  if (tmdbKey) {
    const tmdbId = forceTmdbId || (/^\d+$/.test(page.embedId) ? Number(page.embedId) : null);
    let tmdbResult;
    if (tmdbId) {
      console.log(`\n🎬 ใช้ TMDB ID: ${tmdbId}${forceTmdbId ? '' : ' (จาก zmdb id)'}`);
      tmdbResult = await tmdb.getTmdbShow(tmdbId, tmdbKey, 'en-US');
      if (!tmdbResult && !forceTmdbId) {
        console.warn('⚠️  TMDB ไม่รู้จัก id นี้ ลอง search จากชื่อแทน');
        tmdbResult = await tmdb.searchTmdbTv(page.rawTitle, tmdbKey);
      }
    } else {
      console.log('\n🎬 กำลัง search TMDB...');
      tmdbResult = await tmdb.searchTmdbTv(page.rawTitle, tmdbKey);
    }
    if (tmdbResult) {
      const enName = tmdbResult.name || page.rawTitle;
      const thName = await tmdb.getTmdbShowNameTh(tmdbResult.id, tmdbKey);
      seriesTitle = utils.formatSeriesTitle(enName, thName);
      posterUrl = tmdbResult.poster_path ? `${tmdb.TMDB_IMG}${tmdbResult.poster_path}` : '';
      seasonPosterUrl = posterUrl;
      tmdbShow = tmdbResult;

      const biData = await tmdb.getTmdbSeasonBilingual(tmdbResult.id, tmdbKey, season);
      tmdbEpisodes = isDubbedTrack ? biData.thEpisodes : biData.enEpisodes;
      if (biData.poster) seasonPosterUrl = biData.poster;
      tmdbSeasonName = biData.seasonName;
      seasonAirDate = biData.air_date || '';
      console.log(`✅ พบใน TMDB: "${seriesTitle}" (ID: ${tmdbResult.id}) — ${tmdbEpisodes.length} ตอน`);
    } else {
      console.warn('⚠️  ไม่พบใน TMDB ใช้ชื่อจากหน้าแทน');
    }
  }

  const slug = customOutput || utils.slugify(seriesTitle.replace(/\[.*?\]/g, '').replace(/\(.*?\)/g, '').trim()).toLowerCase();
  const slugFile = slug.endsWith('.txt') ? slug : `${slug}.txt`;
  const resolvedId = idPrefixArg || String(tmdbShow?.id || '');
  const outputFile = resolvedId ? `${resolvedId}-${slugFile}` : slugFile;
  const outputPath = path.resolve(PLAYLIST_DIR, outputFile);

  console.log(`\n🔗 กำลังตรวจ streams (${episodes.length} ตอน)...`);
  const reuse = createStreamReuse({
    enabled: onlyNew, previous: io.loadPrevious(outputPath, cli.chainBase), chainBase: !!cli.chainBase,
    trackName, sourceUrl: seriesUrl, seasonName, seasonNum, epOffset: 0,
  });

  const stations = [];
  const failed = [];
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    process.stdout.write(`  ตอน ${ep.epNum}/${episodes.length}...`);

    if (!ep.hasLinks) {
      failed.push(ep.epNum);
      process.stdout.write(' ⚠️  เว็บยังไม่มีลิงก์ตอนนี้ — ข้าม\n');
      continue;
    }
    const old = reuse.find(ep.epNum);
    if (old) {
      process.stdout.write(' ♻️  มีในไฟล์แล้ว ข้ามการตรวจ ✅\n');
    } else {
      try {
        const r = await verifyEpisodeStream(page.embedId, season, ep.epNum, linkToken);
        process.stdout.write(` ✅ ${r.label} (สูงสุด ${r.quality})\n`);
      } catch (err) {
        failed.push(ep.epNum);
        process.stdout.write(` ❌ ${err.message} — ข้าม\n`);
        continue;
      }
    }

    const tmdbEp = tmdbEpisodes.find((e) => e.episode_number === ep.epNum);
    const epTitle = (tmdbEp?.name || ep.title || '').replace(BIDI_CONTROL_CHARS, '').trim();
    const epThumb = tmdbEp?.still_path ? `${tmdb.TMDB_IMG}${tmdbEp.still_path}` : '';
    stations.push({
      name: utils.buildStationName(ep.epNum, epTitle, isDubbedTrack),
      ...(epThumb && { image: epThumb }),
      url: resolverUrl(page.embedOrigin, page.embedId, season, ep.epNum),
      resolver: RESOLVER_NAME,
      referer: seriesUrl,
      release_date: tmdbEp?.air_date || '',
    });

    if (!old && i < episodes.length - 1) await utils.sleep(400);
  }
  reuse.summary();
  if (stations.length === 0) throw new Error('ไม่มีตอนที่ตรวจผ่านเลย — ไม่เขียนไฟล์');

  const previousPlaylist = io.loadPrevious(outputPath, cli.chainBase);
  const playlist = io.buildOrMergePlaylist({
    outputPath, seriesTitle, posterUrl, seasonPosterUrl, stations,
    trackName, trackReferer: seriesUrl, tmdbSeasonName,
    seasonName, seasonNum, epOffset: 0,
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

  console.log('\n🎉 เสร็จสิ้น!');
  console.log(`   ไฟล์: ${outputFile}`);
  if (failed.length) {
    console.log(`\n⚠️  ตอนที่ไม่ได้เก็บ (ดู error ด้านบน): ${failed.join(', ')} — รัน script ซ้ำเพื่อลองใหม่`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`\n❌ Error: ${err.message}`);
  process.exitCode = 1;
});
