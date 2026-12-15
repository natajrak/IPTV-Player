#!/usr/bin/env node
/**
 * fetch-9nung.js
 * สร้าง / อัปเดต playlist JSON (movie) จาก 9.9nung.com พร้อม metadata จาก TMDB
 * Stream ผ่าน Cloudflare Worker proxy (CDN เช็ค Referer ทุกชั้น)
 *
 * ─── โครงสร้างเว็บ ───────────────────────────────────────────────────────
 *   - หน้าหนัง: <iframe class="nine-player-gate" src="/fembed-{ver}.php?v=embed%2F{id}&...">
 *   - หน้า gate: <iframe id="videoIframe" data-src="/fembed-{ver}.php?resolve=1&v=...">
 *   - resolve=1 → redirect ไป https://fembed.co/embed/{vdoId} (vdohide player)
 *     window.PLAYER_CONFIG = { vdoId, node: { playlist: "vdohls.com", static: ... } }
 *   - master: https://{node.playlist}/{vdoId}/playlist.m3u8 → media m3u8 → segment (vh002.xyz/...jpeg)
 *     ทุกชั้นต้องส่ง Referer = origin ของหน้า embed (fembed.co) ไม่งั้น 403 — browser ตั้งเองไม่ได้
 *     จึงเก็บเป็น URL ผ่าน CF Worker (?url=&referer=) ซึ่ง rewrite media/segment ให้ครบ
 *   - ลิงก์ไม่มี token/expire → เก็บถาวรได้
 *
 * ─── Flags ───────────────────────────────────────────────────────────────
 *   <url>              URL หน้าหนัง 9.9nung.com/movies/...
 *   --track=th|subth   track ใน playlist (default: ตามชื่อหน้า — ไม่มีคำบอกใช้ พากย์ไทย)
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
  console.error('Usage: node fetch-9nung.js <url> [--track=th|subth] [--season=N] [--output=FILE] [--tmdb-id=N]');
  console.error('       node fetch-9nung.js --update-meta[=poster|cover|title] --output=FILE.txt');
  process.exit(1);
}

const SITE_ORIGIN = 'https://9.9nung.com';
const SITE_REFERER = `${SITE_ORIGIN}/`;
const CF_PROXY = 'https://shy-haze-2452.natajrak-p.workers.dev/';
const BASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
};

function proxyUrl(streamUrl, referer) {
  return `${CF_PROXY}?url=${encodeURIComponent(streamUrl)}&referer=${encodeURIComponent(referer)}`;
}

async function fetchPage(url, referer = SITE_REFERER) {
  const res = await fetch(url, { headers: { ...BASE_HEADERS, Referer: referer } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return { html: await res.text(), finalUrl: res.url };
}

/** หน้าหนัง → gate URL + ชื่อ/ปี/โปสเตอร์/track */
async function parsePage(url) {
  console.log(`\n📄 กำลัง fetch หน้า: ${url}`);
  const { html } = await fetchPage(url);
  const $ = cheerio.load(html);
  const gateSrc = ($('iframe.nine-player-gate').attr('src') || '').trim();
  if (!gateSrc) throw new Error('ไม่พบ iframe.nine-player-gate ในหน้า — ไม่ใช่หน้าหนังของ 9.9nung.com');

  const { fullTitle, rawTitle, year } = parsePageTitle(
    $('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text(),
  );
  const rawPoster = ($('meta[property="og:image"]').attr('content') || '').trim();
  const pageTrack = /ซับไทย/.test(fullTitle) && !/พากย์/.test(fullTitle) ? 'ซับไทย' : 'พากย์ไทย';
  console.log(`✅ พบ: "${fullTitle}"${year ? ` (ปี ${year})` : ''} — หน้าเว็บระบุ ${pageTrack}`);
  return { gateUrl: new URL(gateSrc, SITE_ORIGIN).href, rawTitle, year, rawPoster, pageTrack };
}

/** gate → resolve → หน้า embed ของ vdohide → master m3u8 (ผ่าน worker) */
async function resolveStream(gateUrl) {
  const gate = await fetchPage(gateUrl, pageUrl);
  const resolveSrc = (cheerio.load(gate.html)('iframe#videoIframe').attr('data-src') || '').trim();
  if (!resolveSrc) throw new Error('ไม่พบ iframe#videoIframe[data-src] ในหน้า gate');

  const embed = await fetchPage(new URL(resolveSrc, gateUrl).href, gateUrl);
  const m = embed.html.match(/window\.PLAYER_CONFIG\s*=\s*(\{[\s\S]*?\});/);
  if (!m) throw new Error(`ไม่พบ PLAYER_CONFIG ในหน้า embed (${embed.finalUrl})`);
  const cfg = JSON.parse(m[1]);
  const host = cfg?.node?.playlist;
  if (!cfg.vdoId || !host) throw new Error('PLAYER_CONFIG ขาด vdoId / node.playlist');

  const embedOrigin = new URL(embed.finalUrl).origin;
  const referer = `${embedOrigin}/`;
  const master = `https://${host}/${cfg.vdoId}/playlist.m3u8`;
  const check = await fetch(master, { headers: { ...BASE_HEADERS, Referer: referer } });
  const text = check.ok ? await check.text() : '';
  if (!text.startsWith('#EXTM3U')) throw new Error(`master เปิดไม่ได้ (HTTP ${check.status}) ${master}`);
  console.log(`   embed: ${embed.finalUrl}\n   master: ${master}`);
  return { streamUrl: proxyUrl(master, referer), referer };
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
  if (!paths.isMovie) throw new Error('fetch-9nung.js รองรับเฉพาะ movie (--type=movie|anime-movie)');

  const page = await parsePage(pageUrl);
  const trackName = trackArg ? cli.trackName : page.pageTrack;
  const { tmdbShow, seriesTitle, posterUrl } = await resolveMovieMeta({
    tmdb, utils, tmdbKey, forceTmdbId, rawTitle: page.rawTitle, rawPoster: page.rawPoster, year: page.year,
  });

  console.log(`\n🔗 กำลัง fetch stream (${trackName})...`);
  const { streamUrl, referer } = await resolveStream(page.gateUrl);

  const { slugFile, outputFile } = movieFileNames({ utils, seriesTitle, customOutput, idPrefixArg, tmdbShow });
  writeMovie({
    paths, outputFile, slugFile, mainSlugArg, season: seasonNum || 1, seriesTitle, posterUrl, tmdbShow,
    tracks: [{ trackName, streamUrl, referer }],
  });

  console.log('\n🎉 เสร็จสิ้น!');
  console.log(`   ไฟล์: ${outputFile}`);
}

main().catch((err) => {
  console.error(`\n❌ Error: ${err.message}`);
  process.exit(1);
});
