#!/usr/bin/env node
/**
 * fetch-2499hd.js
 * สร้าง / อัปเดต playlist JSON (movie) จาก 2499hdonline.com พร้อม metadata จาก TMDB
 *
 * ─── โครงสร้างเว็บ ───────────────────────────────────────────────────────
 *   - หน้าหนัง: <iframe src="https://2499hdonline.com/play/vid.php?key=2499hdonline&id={id}">
 *   - vid.php บังคับดูโฆษณาแล้วค่อยเปิด iframe 001.play-01.online/embed/player001.php?id={id}
 *     (หน้านั้นตอบ 403 ถ้าไม่ได้โหลดเป็น iframe จาก 2499 — อ่านจาก script ไม่ได้)
 *   - แต่ player ปลายทางโหลด HLS จาก https://api.p2p-cdnmovie.xyz/{quality}/{id}/{id}/index.m3u8
 *     เปิด CORS `*` ไม่เช็ค Referer ไม่มี token (ตัวที่มี ?t=JWT ของเว็บเองล้มเหลว ตัวเปล่าเล่นได้)
 *     segment เป็นไฟล์ .webp แต่เนื้อในคือ MPEG-TS → hls.js เล่นได้ปกติ
 *   - ไม่รู้ quality ล่วงหน้า → ไล่ลอง 1080p/720p/480p/360p เอาตัวแรกที่ตอบ #EXTM3U
 *   - 1 หน้า = 1 player; track ดูจากคำว่า ซับไทย/พากย์ไทย ในหน้า (default พากย์ไทย)
 *
 * ─── Flags ───────────────────────────────────────────────────────────────
 *   <url>              URL หน้าหนัง 2499hdonline.com/{slug}/
 *   --track=th|subth   track ใน playlist (default: ตามหน้าเว็บ)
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
  console.error('Usage: node fetch-2499hd.js <url> [--track=th|subth] [--season=N] [--output=FILE] [--tmdb-id=N]');
  console.error('       node fetch-2499hd.js --update-meta[=poster|cover|title] --output=FILE.txt');
  process.exit(1);
}

const SITE_ORIGIN = 'https://2499hdonline.com';
const CDN_BASE = 'https://api.p2p-cdnmovie.xyz';
const QUALITIES = ['1080p', '720p', '480p', '360p'];
const BASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
};

async function fetchText(url) {
  const res = await fetch(url, { headers: { ...BASE_HEADERS, Referer: `${SITE_ORIGIN}/` } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

/** หน้าหนัง → id ของ player + ชื่อ/ปี/โปสเตอร์/track */
async function parsePage(url) {
  console.log(`\n📄 กำลัง fetch หน้า: ${url}`);
  const html = await fetchText(url);
  const $ = cheerio.load(html);
  const playerSrc = $('iframe[src*="vid.php"]').attr('src') || '';
  const id = (playerSrc.match(/[?&]id=([A-Za-z0-9]+)/) || [])[1];
  if (!id) throw new Error('ไม่พบ iframe vid.php?id= ในหน้า — ไม่ใช่หน้าหนังของ 2499hdonline.com');

  const { fullTitle, rawTitle, year } = parsePageTitle(
    $('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text(),
  );
  const rawPoster = ($('meta[property="og:image"]').attr('content') || '').trim();
  const marker = [
    fullTitle,
    $('meta[property="og:description"]').attr('content'),
    $('meta[name="description"]').attr('content'),
    ...$('script[type="application/ld+json"]').map((_, el) => $(el).html()).get(),
  ].filter(Boolean).join(' ');
  const hasSub = /ซับไทย/.test(marker);
  const hasDub = /พากย์ไทย/.test(marker);
  const pageTrack = hasSub && !hasDub ? 'ซับไทย' : 'พากย์ไทย';
  const trackNote = hasSub || hasDub ? `หน้าเว็บระบุ ${pageTrack}` : `ไม่ระบุ track ใช้ ${pageTrack}`;
  console.log(`✅ พบ: "${fullTitle}" (id=${id}${year ? `, ปี ${year}` : ''}) — ${trackNote}`);
  return { id, rawTitle, year, rawPoster, pageTrack };
}

/** ไล่ quality เอาตัวแรกที่เปิดได้ */
async function resolveStream(id) {
  for (const q of QUALITIES) {
    const url = `${CDN_BASE}/${q}/${id}/${id}/index.m3u8`;
    const text = await fetch(url, { headers: BASE_HEADERS, signal: AbortSignal.timeout(15000) })
      .then((res) => (res.ok ? res.text() : ''))
      .catch(() => '');
    if (text.startsWith('#EXTM3U')) {
      console.log(`   ${q}: ${url}`);
      return url;
    }
  }
  throw new Error(`ไม่พบ playlist บน ${CDN_BASE} สำหรับ id=${id} (ลอง ${QUALITIES.join('/')})`);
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
  if (!paths.isMovie) throw new Error('fetch-2499hd.js รองรับเฉพาะ movie (--type=movie|anime-movie)');

  const page = await parsePage(pageUrl);
  const trackName = trackArg ? cli.trackName : page.pageTrack;
  const { tmdbShow, seriesTitle, posterUrl } = await resolveMovieMeta({
    tmdb, utils, tmdbKey, forceTmdbId, rawTitle: page.rawTitle, rawPoster: page.rawPoster, year: page.year,
  });

  console.log(`\n🔗 กำลัง fetch stream (${trackName})...`);
  const streamUrl = await resolveStream(page.id);

  const { slugFile, outputFile } = movieFileNames({ utils, seriesTitle, customOutput, idPrefixArg, tmdbShow });
  writeMovie({
    paths, outputFile, slugFile, mainSlugArg, season: seasonNum || 1, seriesTitle, posterUrl, tmdbShow,
    tracks: [{ trackName, streamUrl, referer: pageUrl }],
  });

  console.log('\n🎉 เสร็จสิ้น!');
  console.log(`   ไฟล์: ${outputFile}`);
}

main().catch((err) => {
  console.error(`\n❌ Error: ${err.message}`);
  process.exit(1);
});
