#!/usr/bin/env node
/**
 * fetch-goseries4k.js
 * สร้าง / อัปเดต playlist JSON (series) จาก goseries4k.com พร้อม metadata จาก TMDB
 * Stream ผ่าน player dohd007.com (HLS AES-128) → ต้องผ่าน Cloudflare Worker proxy
 *
 * ─── โครงสร้างเว็บ ───────────────────────────────────────────────────────
 *   - goseries4k.com อยู่หลัง Cloudflare: UA แบบ browser ผ่านได้ (curl โดน challenge)
 *     ถ้าวันไหนโดน challenge ให้ตั้ง GOSERIES_COOKIES (cf_clearance) ใน .env — script จะแนบให้
 *   - หน้าซีรีส์หน้าเดียวมีครบทุกตอน:
 *       ปุ่ม <button class="mp-ep-btn" data-id="{postId}">EP N</button>
 *       window.miru_ep_cache = { "{postId}": "<div ...><iframe src=\"about:blank\" data-src=\"https://dohd007.com/embed/{md5}\">" }
 *   - dohd007.com (GetPlayer):
 *       GET /api/v2/stream/{md5}?parent=goseries4k.com   (Referer dohd007) → { stream_id, has_subtitle }
 *       GET /api/stream/{stream_id}/index.m3u8           media playlist (single bitrate, AES-128)
 *       GET /api/stream/{stream_id}/enc.key
 *       segment: https://r2.torbo007.com/stream/{md5}/NNNNg.webp (ไฟล์ .ts เข้ารหัส ตั้งชื่อปลอม)
 *     m3u8 + key รับเฉพาะ Referer dohd007.com และห้ามมี header Origin, segment ไม่มี CORS
 *     → ทุกชั้นต้องผ่าน worker ด้วย referer=https://dohd007.com/embed/{md5}
 *   - stream_id ไม่มี token หมดอายุ (derive จาก md5 + key คงที่) → เก็บ URL worker ตรงๆ ได้
 *   - ตอนที่เว็บยัง encode ไม่เสร็จ m3u8 ตอบ 404 "กำลังประมวลผล" → script เก็บ URL ไว้ก่อน
 *     (URL เดิมจะใช้ได้เมื่อเสร็จ) และแจ้ง ⚠️ รายตอน
 *
 * ─── Setup (เฉพาะเมื่อโดน challenge) ─────────────────────────────────────
 *   GOSERIES_COOKIES ใน tools/.env — DevTools → Network → request หน้า goseries4k → Copy as cURL
 *   Cookie ที่สำคัญคือ cf_clearance (หมดอายุเป็นระยะ ต้อง refresh)
 *
 * ─── Flags ───────────────────────────────────────────────────────────────
 *   <url>              URL หน้าซีรีส์ goseries4k.com/{slug}/
 *   --track=th|subth   default: th (เว็บมีแต่พากย์ไทย)
 *   --season=N         default: 1
 *   --output=FILE      ชื่อไฟล์ผลลัพธ์ใน playlist/series/
 *   --tmdb-id=N        ระบุ TMDB TV ID ตรงๆ
 *   --update-meta[=poster|cover|title]
 *   --only-new         ใช้ stream URL เดิมของตอนที่มีในไฟล์อยู่แล้ว ดึงใหม่เฉพาะตอนใหม่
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
const GOSERIES_COOKIES = (process.env.GOSERIES_COOKIES || '').trim();

if (!seriesUrl && !updateMeta) {
  console.error('Usage: node fetch-goseries4k.js <url> [--track=th|subth] [--season=N] [--output=FILE] [--tmdb-id=N] [--only-new]');
  console.error('       node fetch-goseries4k.js --update-meta[=poster|cover|title] --output=FILE.txt');
  process.exit(1);
}

const SITE_ORIGIN = 'https://goseries4k.com';
const PLAYER_ORIGIN = 'https://dohd007.com';
const EMBED_HOST = /(^|\.)dohd007\.com$/i;
const CF_PROXY = 'https://shy-haze-2452.natajrak-p.workers.dev/';
/** TMDB ชื่อตอนภาษาไทยบางเรื่องมี Unicode bidi isolate (U+2066–2069) ติดมา — ตัดออกไม่ให้เพี้ยนเวลาแสดง */
const BIDI_CONTROL_CHARS = /[\u2066-\u2069\u200E\u200F]/g;

const BASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

function embedReferer(embedId) {
  return `${PLAYER_ORIGIN}/embed/${embedId}`;
}

function proxyUrl(streamUrl, referer) {
  return `${CF_PROXY}?url=${encodeURIComponent(streamUrl)}&referer=${encodeURIComponent(referer)}`;
}

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: { ...BASE_HEADERS, Referer: SITE_ORIGIN + '/', ...(GOSERIES_COOKIES && { Cookie: GOSERIES_COOKIES }) },
  });
  const html = await res.text();
  if (/<title>\s*Just a moment/i.test(html.substring(0, 3000)) || /cf-chl|challenge-platform/.test(html.substring(0, 6000))) {
    throw new Error(GOSERIES_COOKIES
      ? 'ติด Cloudflare challenge — cookies (cf_clearance) หมดอายุ ต้อง refresh GOSERIES_COOKIES ใน .env'
      : 'ติด Cloudflare challenge — ตั้ง GOSERIES_COOKIES (cf_clearance จาก Chrome DevTools) ใน tools/.env แล้วรันใหม่');
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return html;
}

/** @returns {Map<string, string>} postId → embed URL (จาก window.miru_ep_cache) */
function extractEpCache(html) {
  const m = html.match(/window\.miru_ep_cache\s*=\s*(\{[\s\S]*?\});?\s*<\/script>/);
  if (!m) throw new Error('ไม่พบ window.miru_ep_cache ในหน้าเว็บ (โครงสร้างเว็บเปลี่ยน?)');
  let cache;
  try {
    cache = JSON.parse(m[1]);
  } catch (err) {
    throw new Error(`parse miru_ep_cache ไม่ได้: ${err.message}`);
  }
  const map = new Map();
  for (const [postId, snippet] of Object.entries(cache)) {
    const $ = cheerio.load(String(snippet));
    const iframe = $('iframe').first();
    const src = [iframe.attr('data-src'), iframe.attr('src')].find((u) => u && u !== 'about:blank') || '';
    if (src) map.set(String(postId), src);
  }
  return map;
}

function parseEmbedId(embedUrl) {
  let parsed;
  try { parsed = new URL(embedUrl, SITE_ORIGIN); } catch { return null; }
  if (!EMBED_HOST.test(parsed.hostname)) return null;
  const m = parsed.pathname.match(/\/embed\/([a-f0-9]{32})$/i);
  return m ? m[1].toLowerCase() : null;
}

function parseTitle($) {
  const h1 = $('h1').first().text().trim();
  const raw = h1 || $('title').text().trim();
  return raw
    .replace(/^ดูซีรี่ย์\s*/i, '')
    .replace(/\s*\(\d{4}\).*$/, '')
    .replace(/\s*(พากย์ไทย|ซับไทย).*$/, '')
    .replace(/\s*EP\.?\s*\d+.*$/i, '')
    .trim();
}

/** @returns {{ rawTitle: string, episodes: Array<{ epNum: number, postId: string, embedUrl: string, embedId: string }> }} */
async function parsePage(url) {
  console.log(`\n📄 กำลัง fetch หน้า: ${url}`);
  const html = await fetchPage(url);
  const $ = cheerio.load(html);
  const rawTitle = parseTitle($);
  const epCache = extractEpCache(html);

  const episodes = [];
  const seenIds = new Set();
  $('button.mp-ep-btn[data-id]').each((_, el) => {
    const postId = String($(el).attr('data-id') || '').trim();
    const label = $(el).text().replace(/\s+/g, ' ').trim();
    const m = label.match(/EP\.?\s*(\d+)/i);
    if (!postId || !m || seenIds.has(postId)) return;
    const embedUrl = epCache.get(postId);
    if (!embedUrl) {
      console.warn(`⚠️  ${label}: ไม่พบ player ใน miru_ep_cache (data-id=${postId}) — ข้าม`);
      return;
    }
    const embedId = parseEmbedId(embedUrl);
    if (!embedId) {
      console.warn(`⚠️  ${label}: player ไม่ใช่ dohd007 (${embedUrl}) — ข้าม`);
      return;
    }
    seenIds.add(postId);
    episodes.push({ epNum: parseInt(m[1], 10), postId, embedUrl, embedId });
  });
  episodes.sort((a, b) => a.epNum - b.epNum);

  const trackText = $('h1').first().text();
  if (trackText && !trackText.includes(trackName)) {
    console.warn(`⚠️  หัวข้อหน้าไม่ระบุ "${trackName}" (${trackText.trim()}) — ตรวจ --track ให้ตรงกับเว็บ`);
  }

  console.log(`✅ "${rawTitle}" — Series (${episodes.length} ตอน)`);
  return { rawTitle, episodes };
}

// ───── dohd007 stream chain ─────

function parentDomainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'goseries4k.com'; }
}

async function getStreamConfig(embedId, parentDomain) {
  const apiUrl = `${PLAYER_ORIGIN}/api/v2/stream/${embedId}?parent=${encodeURIComponent(parentDomain)}&_=${Date.now()}`;
  const res = await fetch(apiUrl, {
    headers: { 'User-Agent': BASE_HEADERS['User-Agent'], Accept: 'application/json, */*', Referer: embedReferer(embedId) },
  });
  if (!res.ok) throw new Error(`dohd007 config HTTP ${res.status}`);
  const cfg = await res.json();
  if (!cfg || typeof cfg.stream_id !== 'string' || !/^[a-f0-9]{64}$/i.test(cfg.stream_id)) {
    throw new Error(`dohd007 config ไม่มี stream_id (status=${cfg?.status ?? '?'} ${cfg?.message || ''})`.trim());
  }
  return cfg;
}

/** @returns {'ok'|'processing'} */
async function probeMaster(masterUrl, embedId) {
  const res = await fetch(masterUrl, {
    method: 'HEAD',
    headers: { 'User-Agent': BASE_HEADERS['User-Agent'], Referer: embedReferer(embedId) },
  });
  if (res.ok) return 'ok';
  if (res.status === 404 || res.status === 502) return 'processing';
  throw new Error(`m3u8 HTTP ${res.status}`);
}

/** @returns {{ streamUrl: string, status: 'ok'|'processing' }} */
async function resolveEpisodeStream(ep, parentDomain) {
  const cfg = await getStreamConfig(ep.embedId, parentDomain);
  const masterUrl = `${PLAYER_ORIGIN}/api/stream/${cfg.stream_id}/index.m3u8`;
  const status = await probeMaster(masterUrl, ep.embedId);
  return { streamUrl: proxyUrl(masterUrl, embedReferer(ep.embedId)), status };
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

  const { rawTitle, episodes } = await parsePage(seriesUrl);
  if (episodes.length === 0) throw new Error('ไม่พบตอนในหน้าเว็บ');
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
  const parentDomain = parentDomainOf(seriesUrl);

  console.log(`\n🔗 กำลัง fetch streams (${episodes.length} ตอน)...`);
  const reuse = createStreamReuse({
    enabled: onlyNew, previous: io.loadPrevious(outputPath, cli.chainBase), chainBase: !!cli.chainBase,
    trackName, sourceUrl: seriesUrl, seasonName, seasonNum, epOffset: 0,
  });

  const stations = [];
  const processing = [];
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    process.stdout.write(`  ตอน ${ep.epNum}/${episodes.length}...`);

    const old = reuse.find(ep.epNum, { notUrls: [ep.embedUrl] });
    let streamUrl = old?.url || null;
    if (old) {
      process.stdout.write(' ♻️  ใช้ลิงก์เดิม ✅\n');
    } else {
      try {
        const result = await resolveEpisodeStream(ep, parentDomain);
        streamUrl = result.streamUrl;
        if (result.status === 'processing') {
          processing.push(ep.epNum);
          process.stdout.write(` ${ep.embedId.substring(0, 8)}… ⚠️  เว็บยังประมวลผลวิดีโอ (เก็บ URL ไว้ก่อน)\n`);
        } else {
          process.stdout.write(` ${ep.embedId.substring(0, 8)}… ✅\n`);
        }
      } catch (err) {
        process.stdout.write(` ⚠️  ${err.message}\n`);
      }
    }

    const tmdbEp = tmdbEpisodes.find((e) => e.episode_number === ep.epNum) || tmdbEpisodes[i];
    const epTitle = (tmdbEp?.name || '').replace(BIDI_CONTROL_CHARS, '').trim();
    const epThumb = tmdbEp?.still_path ? `${tmdb.TMDB_IMG}${tmdbEp.still_path}` : '';
    stations.push({
      name: utils.buildStationName(ep.epNum, epTitle, isDubbedTrack),
      ...(epThumb && { image: epThumb }),
      url: streamUrl || ep.embedUrl,
      referer: embedReferer(ep.embedId),
      release_date: tmdbEp?.air_date || '',
    });

    if (!old && i < episodes.length - 1) await utils.sleep(400);
  }
  reuse.summary();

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
  if (processing.length) {
    console.log(`\n⚠️  ตอนที่เว็บยังประมวลผลวิดีโอไม่เสร็จ (เล่นยังไม่ได้ตอนนี้): ${processing.join(', ')}`);
    console.log('   URL ที่เก็บไว้จะใช้ได้เองเมื่อเว็บแปลงเสร็จ — ตรวจซ้ำภายหลังโดยรัน script นี้ใหม่');
  }
}

main().catch((err) => {
  console.error(`\n❌ Error: ${err.message}`);
  process.exitCode = 1;
});
