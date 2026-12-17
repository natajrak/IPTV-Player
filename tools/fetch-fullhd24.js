#!/usr/bin/env node
/**
 * fetch-fullhd24.js
 * สร้าง / อัปเดต playlist JSON (movie) จาก fullhd-24.com พร้อม metadata จาก TMDB
 * Stream 4K (2160p ลงถึง 360p ใน master เดียว) ผ่าน Cloudflare Worker proxy
 *
 * ─── โครงสร้างเว็บ ───────────────────────────────────────────────────────
 *   - หน้าหนัง: script มี `const MAIN_VIDEO_URL = 'https://zmdb.net/embed?id={id}&type=movie'`
 *   - zmdb.net API (เรียกจาก Node ได้ตรง ไม่เช็ค referer):
 *       GET /api/embed/bootstrap?id=&type=movie        → { linkToken }  (อายุ ~5 นาที)
 *       GET /api/embed/links?id=&type=movie  (Bearer linkToken)
 *           → playerEmbedLinks[{ language: "พากย์ไทย"|"ซับไทย", qualityLabel, embedUrl }]
 *             embedUrl = https://stream037.com/play/{24hex}?audio=tha|eng&subtitle=...
 *       GET /api/video/{24hex}                          → { data: { hlsUrl, availableQualities } }
 *   - hlsUrl = https://g.zmdb.net/hls/{24hex}/t.{token}/_master?gw_enc=o1
 *       master มี 3 แบบ ตาม asset:
 *         - audio แยก track: video ทุก quality + audio ไทย (DEFAULT) / อังกฤษ + subtitle ไทย/อังกฤษ (.vtt)
 *           ลิงก์ ซับไทย ของแบบนี้ = asset เดียวกับ พากย์ไทย → player เลือกเสียงต้นฉบับ + subtitle ไทย เอง
 *           (รับเมื่อ master มี TYPE=SUBTITLES ภาษาไทย และมี audio ที่ไม่ใช่ไทย)
 *         - audio ฝังใน video (ไม่มี #EXT-X-MEDIA:TYPE=AUDIO): พากย์ไทย กับ ซับไทย เป็นคนละไฟล์
 *           ซับไทย = เสียงต้นฉบับ + ซับไทยฝังในภาพ → รับได้ทั้ง 2 track
 *         - audio แยก track แต่ พากย์ไทย กับ ซับไทย เป็นคนละไฟล์ (ไฟล์ละ audio track เดียว ไม่มี TYPE=SUBTITLES)
 *           ซับไทย = เสียงต้นฉบับ + ซับไทยฝังในภาพ → รับเมื่อไม่มีเสียงไทยและไม่มี subtitle track เลย
 *       playlist ย่อยมี sig+exp อายุ 5 นาที (worker rewrite ตอนเล่น), segment ต้องสลับไป CDN — worker จัดการให้
 *       CORS เปิดเฉพาะ origin zmdb.net → ต้องผ่าน worker
 *   - token ในพาธ master หมดอายุภายในวัน (เจอจริง 8–18 ชม.) → playlist ไม่เก็บ master
 *       เก็บ embed URL ของ zmdb + `resolver: "zmdb"` แล้ว player ขอ master สดจาก worker ตอนเล่น
 *       script นี้ยังวิ่ง chain จนถึง master ตอน fetch เพื่อยืนยันว่าเรื่องนั้นมี พากย์ไทย และเล่นได้
 *   - track ซับไทย เก็บ embed URL ต่อท้าย `&lang=sub` → resolver ใน worker เลือกลิงก์ ซับไทย
 *
 * ─── Flags ───────────────────────────────────────────────────────────────
 *   <url>              URL หน้าหนัง fullhd-24.com/...
 *   --track=th|subth   th = พากย์ไทย (default), subth = ซับไทย (เฉพาะ asset ที่ audio ฝังใน video)
 *   --season=N         เลขภาคใน playlist (ภาค N, default: 1)
 *   --output=FILE      ชื่อ part file ใน playlist/movies/ (ไม่ต้องใส่ path)
 *   --main-slug=NAME   ชื่อ main file (default: slug ของชื่อเรื่อง)
 *   --tmdb-id=N        ระบุ TMDB movie ID ตรงๆ
 *   --update-meta[=poster|cover|title]
 *                      อัปเดต metadata จาก TMDB โดยไม่ fetch stream URLs ใหม่
 *   --type=KIND        movie|anime-movie (default: movie)
 */

const cheerio = require('cheerio');

const { loadEnv } = require('./lib/env');
const { parseArgs } = require('./lib/cli');
const { makePaths } = require('./lib/type-config');
const utils = require('./lib/utils');
const tmdb = require('./lib/tmdb');
const { runUpdateMeta } = require('./lib/update-meta');
const { writeMovie, resolveMovieMeta, movieFileNames, parsePageTitle } = require('./lib/movie-write');

loadEnv(__dirname);

const cli = parseArgs();
const { seriesUrl: pageUrl, tmdbKey, customOutput, mainSlugArg, idPrefixArg,
        trackArg, seasonNum, seasonName, updateMeta, updateMetaMode, noTouch,
        forceTmdbId, typeArg, filterTrack } = cli;

if (!pageUrl && !updateMeta) {
  console.error('Usage: node fetch-fullhd24.js <url> [--season=N] [--output=FILE] [--tmdb-id=N]');
  console.error('       node fetch-fullhd24.js --update-meta[=poster|cover|title] --output=FILE.txt');
  process.exit(1);
}

const SITE_ORIGIN = 'https://fullhd-24.com';
const ZMDB_ORIGIN = 'https://zmdb.net';
const ZMDB_REFERER = `${ZMDB_ORIGIN}/`;
const TRACK_NAME = trackArg ? cli.trackName : 'พากย์ไทย';
const IS_SUB = TRACK_NAME === 'ซับไทย';
const PLAY_ID_RE = /\/play\/([a-f0-9]{24})(?:[/?]|$)/i;
const BASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
};

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers: { ...BASE_HEADERS, Referer: ZMDB_REFERER, ...headers }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

/** หน้าหนัง → zmdb embed id + ชื่อ/ปี/โปสเตอร์ */
async function parsePage(url) {
  console.log(`\n📄 กำลัง fetch หน้า: ${url}`);
  const res = await fetch(url, { headers: { ...BASE_HEADERS, Referer: `${SITE_ORIGIN}/` } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const html = await res.text();
  const m = html.match(/MAIN_VIDEO_URL\s*=\s*['"]([^'"]+)['"]/);
  if (!m) throw new Error('ไม่พบ MAIN_VIDEO_URL ในหน้า — ไม่ใช่หน้าหนังของ fullhd-24.com');
  const embed = new URL(m[1]);
  const embedId = embed.searchParams.get('id');
  const embedUrl = `${embed.origin}/embed?id=${encodeURIComponent(embedId || '')}&type=movie`;
  const embedType = embed.searchParams.get('type') || 'movie';
  if (!/(^|\.)zmdb\.net$/i.test(embed.hostname) || !embedId) throw new Error(`รูปแบบ player ไม่รู้จัก: ${m[1]}`);
  if (embedType !== 'movie') throw new Error(`หน้านี้เป็น ${embedType} — script นี้รองรับเฉพาะ movie`);

  const $ = cheerio.load(html);
  const { fullTitle, rawTitle, year } = parsePageTitle(
    $('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text(),
  );
  const rawPoster = ($('meta[property="og:image"]').attr('content') || '').trim();
  console.log(`✅ พบ: "${fullTitle}"${year ? ` (ปี ${year})` : ''} — zmdb id ${embedId}`);
  return { embedId, embedUrl, rawTitle, year, rawPoster };
}

/** zmdb: bootstrap → links → เลือกลิงก์ตาม track → /api/video → ยืนยัน master เปิดได้และเสียงตรง track (ตัว URL ไม่ถูกเก็บ) */
async function verifyStream(embedId) {
  const q = `id=${encodeURIComponent(embedId)}&type=movie`;
  const boot = await fetchJson(`${ZMDB_ORIGIN}/api/embed/bootstrap?${q}`);
  if (!boot?.success || !boot.linkToken) throw new Error(`bootstrap ไม่สำเร็จ: ${boot?.error || 'ไม่มี linkToken'}`);

  const links = await fetchJson(`${ZMDB_ORIGIN}/api/embed/links?${q}`, { Authorization: `Bearer ${boot.linkToken}` });
  if (!links?.success || !Array.isArray(links.playerEmbedLinks)) throw new Error(`links ไม่สำเร็จ: ${links?.error || 'ไม่มี playerEmbedLinks'}`);
  const have = links.playerEmbedLinks.map((l) => `${l.language} ${l.qualityLabel} (${l.serverLabel})`).join(', ');
  const link = links.playerEmbedLinks.find((l) => l.language === TRACK_NAME && l.embedUrl);
  if (!link) throw new Error(`เว็บไม่มี ${TRACK_NAME} (มี: ${have || 'ไม่มีลิงก์'})`);
  const playId = (link.embedUrl.match(PLAY_ID_RE) || [])[1];
  if (!playId) throw new Error(`รูปแบบ embedUrl ไม่รู้จัก: ${link.embedUrl}`);

  const video = await fetchJson(`${ZMDB_ORIGIN}/api/video/${playId}`);
  const master = video?.data?.hlsUrl;
  if (!video?.success || !master) throw new Error(`video ไม่สำเร็จ: ${video?.error || 'ไม่มี hlsUrl'}`);

  const check = await fetch(master, { headers: BASE_HEADERS, signal: AbortSignal.timeout(15000) });
  const text = check.ok ? await check.text() : '';
  if (!text.startsWith('#EXTM3U')) throw new Error(`master เปิดไม่ได้ (HTTP ${check.status}) ${master}`);
  const heights = [...text.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((h) => Number(h[1]));
  const audioGroups = /#EXT-X-MEDIA:TYPE=AUDIO/.test(text);
  if (audioGroups) {
    if (IS_SUB) {
      const thaiSubs = /#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]*LANGUAGE="th"/.test(text);
      const anySubs = /#EXT-X-MEDIA:TYPE=SUBTITLES/.test(text);
      const thaiAudio = /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*LANGUAGE="th"/.test(text);
      const originalAudio = /#EXT-X-MEDIA:TYPE=AUDIO(?![^\n]*LANGUAGE="th")/.test(text);
      if (!originalAudio) throw new Error('master ไม่มีเสียงต้นฉบับ (มีแต่เสียงไทย)');
      const burnedIn = !thaiAudio && !anySubs;
      if (!thaiSubs && !burnedIn) throw new Error('master ไม่มี subtitle track ภาษาไทย');
    } else {
      const thaiAudio = /#EXT-X-MEDIA:TYPE=AUDIO[^\n]*LANGUAGE="th"[^\n]*DEFAULT=YES/.test(text);
      if (!thaiAudio) throw new Error('master ไม่มี audio ไทยเป็น DEFAULT — ตรวจสอบ track ก่อนใช้');
    }
  } else if (!/#EXT-X-STREAM-INF:[^\n]*CODECS="[^"]*mp4a/.test(text)) {
    throw new Error('master ไม่มี audio ทั้งแบบแยก track และแบบฝังใน video');
  }

  console.log(`   ลิงก์: ${have}`);
  console.log(`   master: ${master}`);
  console.log(`   quality: ${(video.data.availableQualities || []).join(', ') || '?'} (สูงสุด ${Math.max(0, ...heights)}p)`);
}

async function main() {
  const paths = makePaths({ typeArg: typeArg || 'movie', scriptDir: __dirname, defaultType: 'movie' });
  if (updateMeta) {
    await runUpdateMeta({
      playlistDir: paths.playlistDir, indexPath: paths.indexPath, githubRawBase: paths.githubRawBase,
      isMovie: paths.isMovie, tmdbKey, customOutput, seasonName, filterTrack,
      updateMetaMode, forceTmdbId, noTouch,
    });
    return;
  }
  if (!paths.isMovie) throw new Error('fetch-fullhd24.js รองรับเฉพาะ movie (--type=movie|anime-movie)');
  if (trackArg && !['พากย์ไทย', 'ซับไทย'].includes(TRACK_NAME)) {
    throw new Error(`fetch-fullhd24.js ไม่รู้จัก --track=${trackArg} (ใช้ th หรือ subth)`);
  }

  const page = await parsePage(pageUrl);
  const { tmdbShow, seriesTitle, posterUrl } = await resolveMovieMeta({
    tmdb, utils, tmdbKey, forceTmdbId, rawTitle: page.rawTitle, rawPoster: page.rawPoster, year: page.year,
  });

  console.log(`\n🔗 กำลังตรวจ stream (${TRACK_NAME})...`);
  await verifyStream(page.embedId);
  const streamUrl = IS_SUB ? `${page.embedUrl}&lang=sub` : page.embedUrl;
  console.log(`   เก็บ: ${streamUrl} (resolver: zmdb)`);

  const { slugFile, outputFile } = movieFileNames({ utils, seriesTitle, customOutput, idPrefixArg, tmdbShow });
  writeMovie({
    paths, outputFile, slugFile, mainSlugArg, season: seasonNum || 1, seriesTitle, posterUrl, tmdbShow,
    tracks: [{ trackName: TRACK_NAME, streamUrl, referer: pageUrl, resolver: 'zmdb' }],
  });

  console.log('\n🎉 เสร็จสิ้น!');
  console.log(`   ไฟล์: ${outputFile}`);
}

main().catch((err) => {
  console.error(`\n❌ Error: ${err.message}`);
  process.exitCode = 1;
});
