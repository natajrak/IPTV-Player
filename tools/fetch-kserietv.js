#!/usr/bin/env node
/**
 * fetch-kserietv.js
 * สร้าง / อัปเดต playlist JSON (series) จาก kserietv.com พร้อม metadata จาก TMDB
 * Stream ผ่าน Cloudflare Worker proxy (CDN เช็ค Referer ของ playlist)
 *
 * ─── โครงสร้างเว็บ ───────────────────────────────────────────────────────
 *   - หน้าเรื่อง: <a class="su-episode-link" href="/episode/..."><span class="su-episode-number">EP. N</span></a> ครบทุกตอน
 *   - หน้าตอน: <div data-supm-player data-episode-id="{id}" data-source-key="thai_dub|thai_sub">
 *   - POST /wp-admin/admin-ajax.php action=supm_resolve_player&episode_id=&source_key=
 *       → { data: { mode: "player", url: "https://kseries.playhdhls.xyz/embed/{vdoId}" } }
 *       ตอนที่ไม่มี track นั้นได้ mode "youtube" (ตัวอย่างหนัง) หรือ "unavailable" → ข้าม ไม่เก็บลงไฟล์
 *   - หน้า embed (vdohide player ตระกูลเดียวกับ 9nung):
 *       window.PLAYER_CONFIG = { vdoId, node: { playlist: "vdohls.com", static: ... } }
 *   - master: https://{node.playlist}/{vdoId}/playlist.m3u8 → media m3u8 → segment .jpeg (จริงๆ คือ .ts)
 *     playlist ทุกชั้นต้องส่ง Referer = origin ของหน้า embed ไม่งั้น 403 → เก็บเป็น URL ผ่าน CF Worker
 *     segment (cdn-1.avxtube-N.xyz, vh012.xyz) เปิด CORS ไม่เช็ค referer → DIRECT_HOSTS ใน worker ให้ browser โหลดตรง
 *   - ลิงก์ไม่มี token/expire → เก็บถาวรได้
 *
 * ─── Flags ───────────────────────────────────────────────────────────────
 *   <url>              URL หน้าเรื่อง kserietv.com/{slug}/
 *   --track=th|subth   default: th
 *   --season=N         default: 1 (เว็บแยกหน้าละ season)
 *   --output=FILE      ชื่อไฟล์ผลลัพธ์ใน playlist/series/
 *   --tmdb-id=N        ระบุ TMDB TV ID ตรงๆ
 *   --update-meta[=poster|cover|title]
 *   --only-new         ใช้ stream URL เดิมของตอนที่มีในไฟล์แล้ว ดึงใหม่เฉพาะตอนใหม่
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
const SOURCE_KEYS = { 'พากย์ไทย': 'thai_dub', 'ซับไทย': 'thai_sub' };

if (!seriesUrl && !updateMeta) {
  console.error('Usage: node fetch-kserietv.js <url> [--track=th|subth] [--season=N] [--output=FILE] [--tmdb-id=N] [--only-new]');
  console.error('       node fetch-kserietv.js --update-meta[=poster|cover|title] --output=FILE.txt');
  process.exit(1);
}

const SITE_ORIGIN = 'https://kserietv.com';
const RESOLVE_URL = `${SITE_ORIGIN}/wp-admin/admin-ajax.php`;
const CF_PROXY = 'https://shy-haze-2452.natajrak-p.workers.dev/';
const REQUEST_TIMEOUT_MS = 20000;
/** TMDB ชื่อตอนภาษาไทยบางเรื่องมี Unicode bidi isolate (U+2066–2069) ติดมา — ตัดออกไม่ให้เพี้ยนเวลาแสดง */
const BIDI_CONTROL_CHARS = /[\u2066-\u2069\u200E\u200F]/g;

const BASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
};

function proxyUrl(streamUrl, referer) {
  return `${CF_PROXY}?url=${encodeURIComponent(streamUrl)}&referer=${encodeURIComponent(referer)}`;
}

async function request(url, { referer = `${SITE_ORIGIN}/`, ...options } = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { ...BASE_HEADERS, Referer: referer, ...options.headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res;
}

/** "Percy Jackson ... Season 3 (2026) ชื่อไทย ซีซั่น 3" → "Percy Jackson ..." */
function parseTitle($) {
  return ($('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text())
    .replace(/\s+/g, ' ')
    .replace(/^\s*ดู(ซีรีส์|ซีรี่ส์|ซีรี่ย์)\s*/, '')
    .replace(/\s*\(\d{4}\).*$/, '')
    .replace(/\s*(Season\s+\d+|ซีซั่น\s*\d+).*$/i, '')
    .replace(/\s*(พากย์ไทย|ซับไทย).*$/, '')
    .trim();
}

/** @returns {Promise<{ rawTitle: string, episodes: Array<{ epNum: number, pageUrl: string }> }>} */
async function parsePage(url) {
  console.log(`\n📄 กำลัง fetch หน้า: ${url}`);
  const $ = cheerio.load(await (await request(url)).text());
  const rawTitle = parseTitle($);

  const episodes = new Map();
  $('a.su-episode-link[href]').each((_, el) => {
    const label = $(el).find('.su-episode-number').text().replace(/\s+/g, ' ').trim();
    const m = label.match(/^EP\.?\s*(\d+(?:\.\d+)?)$/i);
    if (!m) {
      console.warn(`⚠️  อ่านเลขตอนไม่ได้: "${label}" — ข้าม`);
      return;
    }
    const epNum = Number(m[1]);
    if (!episodes.has(epNum)) episodes.set(epNum, { epNum, pageUrl: new URL($(el).attr('href'), SITE_ORIGIN).href });
  });
  if (episodes.size === 0) throw new Error('ไม่พบรายการตอนในหน้า — ไม่ใช่หน้าเรื่องของ kserietv.com');

  console.log(`✅ พบ: "${rawTitle}" — ${episodes.size} ตอน`);
  return { rawTitle, episodes: [...episodes.values()].sort((a, b) => a.epNum - b.epNum) };
}

/** หน้าตอน → embed URL ของ track ที่ขอ, null = เว็บไม่มี track นี้ในตอนนั้น */
async function getEmbedUrl(pageUrl) {
  const $ = cheerio.load(await (await request(pageUrl, { referer: seriesUrl })).text());
  const episodeId = $('[data-supm-player][data-episode-id]').first().attr('data-episode-id');
  if (!episodeId) throw new Error('ไม่พบ data-episode-id ในหน้าตอน');

  const res = await request(RESOLVE_URL, {
    method: 'POST',
    referer: pageUrl,
    headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: new URLSearchParams({ action: 'supm_resolve_player', episode_id: episodeId, source_key: SOURCE_KEYS[trackName] }),
  });
  const json = await res.json();
  const { mode, url, message } = json?.data || {};
  if (!json?.success) throw new Error(`resolve ไม่สำเร็จ: ${message || 'ไม่มีข้อความ'}`);
  if (mode === 'youtube' || mode === 'unavailable') return null;
  if (mode !== 'player' || !url) throw new Error(`resolve ตอบ mode ไม่รู้จัก: ${mode}`);
  return url;
}

/** หน้า embed ของ vdohide → master m3u8 ที่เปิดได้จริง */
async function resolveMaster(embedUrl) {
  const embed = await request(embedUrl);
  const referer = `${new URL(embed.url).origin}/`;
  const m = (await embed.text()).match(/window\.PLAYER_CONFIG\s*=\s*(\{[\s\S]*?\});/);
  if (!m) throw new Error(`ไม่พบ PLAYER_CONFIG ในหน้า embed (${embedUrl})`);
  const cfg = JSON.parse(m[1]);
  const host = cfg?.node?.playlist;
  if (!cfg.vdoId || !host) throw new Error('PLAYER_CONFIG ขาด vdoId / node.playlist');

  const master = `https://${host}/${cfg.vdoId}/playlist.m3u8`;
  const text = await (await request(master, { referer })).text();
  if (!text.startsWith('#EXTM3U')) throw new Error(`master ไม่ใช่ m3u8 (${master})`);
  const heights = [...text.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((h) => Number(h[1]));
  return { url: proxyUrl(master, referer), referer, quality: heights.length ? `${Math.max(...heights)}p` : 'ไม่ระบุ' };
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
  if (!SOURCE_KEYS[trackName]) throw new Error(`fetch-kserietv.js ไม่รู้จัก --track=${trackArg} (ใช้ th หรือ subth)`);

  const { rawTitle, episodes } = await parsePage(seriesUrl);
  console.log(`📌 track: ${trackName}`);

  let seriesTitle = rawTitle;
  let posterUrl = '';
  let seasonPosterUrl = '';
  let tmdbEpisodes = [];
  let tmdbSeasonName = null;
  let tmdbShow = null;
  let seasonAirDate = '';

  if (tmdbKey) {
    let tmdbResult;
    if (forceTmdbId) {
      console.log(`\n🎬 ใช้ TMDB ID ที่ระบุ: ${forceTmdbId}`);
      tmdbResult = await tmdb.getTmdbShow(forceTmdbId, tmdbKey, 'en-US');
    } else {
      console.log('\n🎬 กำลัง search TMDB...');
      tmdbResult = await tmdb.searchTmdbTv(rawTitle, tmdbKey);
    }
    if (tmdbResult) {
      const enName = tmdbResult.name || rawTitle;
      const thName = await tmdb.getTmdbShowNameTh(tmdbResult.id, tmdbKey);
      seriesTitle = utils.formatSeriesTitle(enName, thName);
      posterUrl = tmdbResult.poster_path ? `${tmdb.TMDB_IMG}${tmdbResult.poster_path}` : '';
      seasonPosterUrl = posterUrl;
      tmdbShow = tmdbResult;

      const biData = await tmdb.getTmdbSeasonBilingual(tmdbResult.id, tmdbKey, seasonNum || 1);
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

  console.log(`\n🔗 กำลัง fetch streams (${episodes.length} ตอน)...`);
  const previousPlaylist = io.loadPrevious(outputPath, cli.chainBase);
  const reuse = createStreamReuse({
    enabled: onlyNew, previous: previousPlaylist, chainBase: !!cli.chainBase,
    trackName, sourceUrl: seriesUrl, seasonName, seasonNum, epOffset: 0,
  });

  const stations = [];
  const noTrack = [];
  const failed = [];
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    process.stdout.write(`  ตอน ${ep.epNum}/${episodes.length}...`);

    const old = reuse.find(ep.epNum);
    let stream = old;
    if (old) {
      process.stdout.write(' ♻️  ใช้ลิงก์เดิม ✅\n');
    } else {
      try {
        const embedUrl = await getEmbedUrl(ep.pageUrl);
        if (embedUrl) {
          stream = await resolveMaster(embedUrl);
          process.stdout.write(` ✅ ${stream.quality}\n`);
        } else {
          noTrack.push(ep.epNum);
          process.stdout.write(` ⏭️  เว็บไม่มี${trackName}ตอนนี้ — ข้าม\n`);
        }
      } catch (err) {
        failed.push(ep.epNum);
        process.stdout.write(` ❌ ${err.message} — ข้าม\n`);
      }
      if (i < episodes.length - 1) await utils.sleep(400);
    }
    if (!stream) continue;

    const tmdbEp = tmdbEpisodes.find((e) => e.episode_number === ep.epNum);
    const epTitle = (tmdbEp?.name || '').replace(BIDI_CONTROL_CHARS, '').trim();
    const epThumb = tmdbEp?.still_path ? `${tmdb.TMDB_IMG}${tmdbEp.still_path}` : '';
    stations.push({
      name: utils.buildStationName(ep.epNum, epTitle, isDubbedTrack),
      ...(epThumb && { image: epThumb }),
      url: stream.url,
      referer: stream.referer,
      release_date: tmdbEp?.air_date || '',
    });
  }
  reuse.summary();
  if (stations.length === 0) throw new Error(`ไม่มีตอนที่ดึง${trackName}ได้เลย — ไม่เขียนไฟล์`);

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
  if (noTrack.length) console.log(`\n⏭️  ตอนที่เว็บไม่มี${trackName}: ${noTrack.join(', ')}`);
  if (failed.length) {
    console.log(`\n⚠️  ตอนที่ดึงไม่สำเร็จ (ดู error ด้านบน): ${failed.join(', ')} — รัน script ซ้ำเพื่อลองใหม่`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`\n❌ Error: ${err.message}`);
  process.exitCode = 1;
});
