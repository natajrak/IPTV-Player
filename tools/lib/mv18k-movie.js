/**
 * Fetch movie จากเว็บ WordPress theme ตระกูล "MK" (nungfreethai.com, 037hd4k.com) ที่ใช้ player play.mv18k.com
 *
 * ─── โครงสร้างเว็บ ───────────────────────────────────────────────────────
 *   - หน้าหนังมี <div id="{prefix}-screen" data-id="{postId}"> (prefix ต่างกันตาม theme: rv / au)
 *   - GET /wp-admin/admin-ajax.php?action=mk_player&id={postId}
 *     → { success, data: { player: "{site}/embed/?link={encoded mv18k url}" } }
 *   - link = https://play.mv18k.com/play/{id}?title=... → หน้า player มี window.PLAYER_CONFIG
 *     sources: [{ server, audio: "dub"|"sub", hls: "/hls/{id}.m3u8" }, ...]  (movie: episodes = null)
 *   - master m3u8 บน play.mv18k.com เปิด CORS `*` ไม่เช็ค Referer ไม่มี token
 *   - แต่ละ server ภาพต่างกัน (เช่น server 1 = 480p บน tiktokcdn เปิด CORS, server 3 = 1080p บน cdn.mv18k.com ไม่เปิด CORS)
 *     และบาง server segment หายเป็นช่วง (PNG ว่าง 67 byte / 404)
 *     → ตัด server ที่ไฟล์สั้นผิดปกติหรือ segment หาย แล้วเลือกตัวที่ภาพสูงสุด ถ้า segment ไม่เปิด CORS เก็บเป็น URL ผ่าน CF Worker
 *
 * ─── Flags (ทุก script ที่ใช้ lib นี้) ───────────────────────────────────
 *   <url>              URL หน้าหนัง
 *   --track=th|subth   ดึงเฉพาะ track นั้น (ไม่ใส่ = ทุก track ที่เว็บมี พากย์ไทยก่อน)
 *   --season=N         เลขภาคใน playlist (ภาค N, default: 1)
 *   --output=FILE      ชื่อ part file ใน playlist/movies/ (ไม่ต้องใส่ path)
 *   --main-slug=NAME   ชื่อ main file (default: slug ของชื่อเรื่อง)
 *   --tmdb-id=N        ระบุ TMDB movie ID ตรงๆ (หน้า Encore/ฉบับพิเศษ search อาจได้คนละเรื่อง)
 *   --update-meta[=poster|cover|title]
 *                      อัปเดต metadata จาก TMDB โดยไม่ fetch stream URLs ใหม่
 *   --type=KIND        movie|anime-movie (default: movie)
 */

const cheerio = require('cheerio');

const { loadEnv } = require('./env');
const { parseArgs } = require('./cli');
const { makePaths } = require('./type-config');
const utils = require('./utils');
const tmdb = require('./tmdb');
const { runUpdateMeta } = require('./update-meta');
const { writeMovie, resolveMovieMeta, movieFileNames, parsePageTitle } = require('./movie-write');

const AUDIO_TRACK = { dub: 'พากย์ไทย', sub: 'ซับไทย' };
const CF_PROXY = 'https://shy-haze-2452.natajrak-p.workers.dev/';
const SEGMENT_SAMPLES = 20;
const SEGMENT_MIN_BYTES = 1024;

const proxyUrl = (streamUrl, referer) => `${CF_PROXY}?url=${encodeURIComponent(streamUrl)}&referer=${encodeURIComponent(referer)}`;
const BASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'th-TH,th;q=0.9,en;q=0.8',
};

/**
 * @param {object} site
 * @param {string} site.scriptName   ชื่อไฟล์ script (ใช้ใน usage)
 * @param {string} site.scriptDir    __dirname ของ script (ให้ makePaths หา playlist dir)
 * @param {string} site.origin       เช่น https://www.nungfreethai.com
 * @param {string} site.screenSelector  selector ของกล่อง player ที่มี data-id เช่น #rv-screen
 */
async function runMv18kMovie(site) {
  loadEnv(site.scriptDir);
  const cli = parseArgs();
  const { seriesUrl: pageUrl, tmdbKey, customOutput, mainSlugArg, idPrefixArg,
          trackArg, seasonNum, seasonName, updateMeta, updateMetaMode, noTouch,
          forceTmdbId, typeArg, filterTrack } = cli;

  if (!pageUrl && !updateMeta) {
    console.error(`Usage: node ${site.scriptName} <url> [--track=th|subth] [--season=N] [--output=FILE] [--tmdb-id=N]`);
    console.error(`       node ${site.scriptName} --update-meta[=poster|cover|title] --output=FILE.txt`);
    process.exit(1);
  }

  const siteReferer = `${site.origin}/`;

  async function fetchText(url, headers = {}) {
    const res = await fetch(url, { headers: { ...BASE_HEADERS, Referer: siteReferer, ...headers } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.text();
  }

  /** หน้าหนัง → postId + ชื่อ/ปี/โปสเตอร์ */
  async function parsePage(url) {
    console.log(`\n📄 กำลัง fetch หน้า: ${url}`);
    const $ = cheerio.load(await fetchText(url));
    const postId = ($(site.screenSelector).attr('data-id') || '').trim();
    if (!postId) throw new Error(`ไม่พบ ${site.screenSelector}[data-id] ในหน้า — ไม่ใช่หน้าหนังของ ${site.origin}`);

    const { fullTitle, rawTitle, year } = parsePageTitle($('h1').first().text() || $('meta[property="og:title"]').attr('content'));
    const rawPoster = ($('meta[property="og:image"]').attr('content') || '').trim();
    console.log(`✅ พบ: "${fullTitle}" (post=${postId}${year ? `, ปี ${year}` : ''})`);
    return { postId, rawTitle, year, rawPoster };
  }

  /** mk_player → URL หน้า player ของ mv18k */
  async function getPlayerUrl(postId) {
    const res = await fetch(`${site.origin}/wp-admin/admin-ajax.php?action=mk_player&id=${encodeURIComponent(postId)}`, {
      headers: { ...BASE_HEADERS, Referer: siteReferer, 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (!res.ok) throw new Error(`mk_player HTTP ${res.status}`);
    const json = await res.json();
    const player = json?.data?.player;
    if (!json?.success || !player) throw new Error('mk_player ไม่มี player URL (ยังไม่มีวิดีโอ?)');
    const link = new URL(player).searchParams.get('link');
    if (!link) throw new Error(`รูปแบบ player ไม่รู้จัก: ${player}`);
    return link;
  }

  /** หน้า player mv18k → sources */
  async function getSources(playerUrl) {
    const html = await fetchText(playerUrl);
    const m = html.match(/window\.PLAYER_CONFIG\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
    if (!m) throw new Error('ไม่พบ PLAYER_CONFIG ในหน้า player');
    const cfg = JSON.parse(m[1]);
    if (Array.isArray(cfg.episodes) && cfg.episodes.length) throw new Error('หน้านี้เป็น series (PLAYER_CONFIG.episodes) — script นี้รองรับเฉพาะ movie');
    const sources = (cfg.sources || []).filter((s) => s.hls && AUDIO_TRACK[s.audio]);
    if (!sources.length) throw new Error('PLAYER_CONFIG ไม่มี sources');
    return { origin: new URL(playerUrl).origin, sources };
  }

  async function fetchPlaylist(url) {
    const res = await fetch(url, { headers: BASE_HEADERS });
    const text = res.ok ? await res.text() : '';
    if (!text.startsWith('#EXTM3U')) throw new Error(`HTTP ${res.status}`);
    return text;
  }

  const uris = (text, base) => text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => new URL(l.startsWith('//') ? `https:${l}` : l, base).href);

  const firstUri = (text, base) => {
    const [uri] = uris(text, base);
    if (!uri) throw new Error('playlist ว่าง');
    return uri;
  };

  /** segment ที่ใช้ได้ต้องตอบ 2xx และได้ครบ 1KB ตาม Range — ตัวที่หายบาง server ตอบเป็น PNG ว่าง 67 byte หรือ 404 */
  async function fetchSegmentHead(url) {
    try {
      const res = await fetch(url, { headers: { ...BASE_HEADERS, Origin: 'http://localhost', Range: `bytes=0-${SEGMENT_MIN_BYTES - 1}` } });
      const size = res.ok ? (await res.arrayBuffer()).byteLength : 0;
      return { ok: size >= SEGMENT_MIN_BYTES, cors: !!res.headers.get('access-control-allow-origin') };
    } catch {
      return { ok: false, cors: false };
    }
  }

  /**
   * ตรวจ server หนึ่งตัว: master → media → สุ่ม segment กระจายทั้งเรื่อง
   * @returns {Promise<{height:number, minutes:number, cors:boolean, health:number}>}
   *   height = ความสูงภาพสูงสุดใน master, minutes = ความยาว media playlist,
   *   cors = segment เปิด CORS ให้ browser โหลดตรงได้, health = สัดส่วน segment ตัวอย่างที่โหลดได้ครบ (0–1)
   */
  async function probeServer(masterUrl) {
    const master = await fetchPlaylist(masterUrl);
    const heights = [...master.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((m) => Number(m[1]));
    const mediaUrl = master.includes('#EXT-X-STREAM-INF') ? firstUri(master, masterUrl) : masterUrl;
    const media = mediaUrl === masterUrl ? master : await fetchPlaylist(mediaUrl);
    const segs = uris(media, mediaUrl);
    if (!segs.length) throw new Error('media playlist ว่าง');
    const picks = [...new Set(Array.from({ length: SEGMENT_SAMPLES }, (_, i) => Math.floor((i * (segs.length - 1)) / SEGMENT_SAMPLES)))];
    const results = await Promise.all(picks.map((i) => fetchSegmentHead(segs[i])));
    const okCount = results.filter((r) => r.ok).length;
    if (!okCount) throw new Error('โหลด segment ไม่ได้เลย');
    const minutes = [...media.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0) / 60;
    return {
      height: heights.length ? Math.max(...heights) : 0,
      minutes,
      cors: results.some((r) => r.ok && r.cors),
      health: okCount / results.length,
    };
  }

  /**
   * ตรวจทุก server ของ track แล้วคืน stream URL ของตัวที่ภาพสูงสุดในกลุ่มที่ใช้ได้ (null = ใช้ไม่ได้สักตัว)
   * ตัดทิ้งก่อนเลือก: ยาวไม่ถึง 90% ของตัวที่ยาวสุด (เจอจริง: 1080p แต่ยาว 90 จาก 152 นาที)
   * และ segment ตัวอย่างโหลดไม่ได้แม้แต่ชิ้นเดียว (เจอจริง: server บน tiktokcdn หาย 10–40% ตัวที่สุ่มผ่าน 9/10 ก็ยังหาย ~10%)
   */
  async function pickServer(origin, candidates, trackName) {
    const probed = await Promise.all(candidates.map(async (s) => {
      const url = new URL(s.hls, origin).href;
      try {
        return { ...(await probeServer(url)), url, server: s.server };
      } catch (err) {
        return { server: s.server, error: err.message };
      }
    }));
    const longest = Math.max(0, ...probed.filter((p) => !p.error).map((p) => p.minutes));
    const complete = (p) => !p.error && p.minutes >= longest * 0.9;
    const usable = (p) => complete(p) && p.health === 1;
    const notes = probed.map((p) => (p.error
      ? `server ${p.server} ✗ (${p.error})`
      : `server ${p.server} ${p.height || '?'}p ${Math.round(p.minutes)}m seg ${Math.round(p.health * 100)}%`
        + `${complete(p) ? '' : ' ไม่ครบ'}${p.cors ? '' : ' (no CORS)'}`));
    const best = probed.filter(usable).sort((a, b) => b.height - a.height || b.health - a.health)[0];
    if (!best) {
      console.log(`  ${trackName}: ${notes.join(', ')} — ข้าม`);
      return null;
    }
    console.log(`  ${trackName}: ${notes.join(', ')} → ✅ server ${best.server}${best.cors ? '' : ' ผ่าน worker'}`);
    return best.cors ? best.url : proxyUrl(best.url, `${origin}/`);
  }

  /** ต่อ track: เลือก server ที่ภาพสูงสุด — segment ไม่เปิด CORS ให้ห่อด้วย CF Worker */
  async function pickStreams({ origin, sources }, wanted) {
    const have = [...new Set(sources.map((s) => AUDIO_TRACK[s.audio]))].join(', ');
    const tracks = [];
    for (const [audio, trackName] of Object.entries(AUDIO_TRACK)) {
      if (wanted && trackName !== wanted) continue;
      const candidates = sources.filter((s) => s.audio === audio);
      if (!candidates.length && wanted) throw new Error(`เว็บไม่มี ${trackName} (มี: ${have})`);
      const streamUrl = candidates.length ? await pickServer(origin, candidates, trackName) : null;
      if (streamUrl) tracks.push({ trackName, streamUrl, referer: pageUrl });
    }
    return tracks;
  }

  const paths = makePaths({ typeArg: typeArg || 'movie', scriptDir: site.scriptDir, defaultType: 'movie' });
  if (updateMeta) {
    await runUpdateMeta({
      playlistDir: paths.playlistDir, indexPath: paths.indexPath, githubRawBase: paths.githubRawBase,
      isMovie: paths.isMovie, tmdbKey, customOutput, seasonName, filterTrack,
      updateMetaMode, forceTmdbId, noTouch,
    });
    return;
  }
  if (!paths.isMovie) throw new Error(`${site.scriptName} รองรับเฉพาะ movie (--type=movie|anime-movie)`);

  const page = await parsePage(pageUrl);
  const { tmdbShow, seriesTitle, posterUrl } = await resolveMovieMeta({
    tmdb, utils, tmdbKey, forceTmdbId, rawTitle: page.rawTitle, rawPoster: page.rawPoster, year: page.year,
  });

  console.log('\n🔗 กำลัง fetch stream...');
  const tracks = await pickStreams(await getSources(await getPlayerUrl(page.postId)), trackArg ? cli.trackName : null);
  if (!tracks.length) throw new Error('ไม่ได้ลิงก์ stream เลย — ไม่บันทึกไฟล์');

  const { slugFile, outputFile } = movieFileNames({ utils, seriesTitle, customOutput, idPrefixArg, tmdbShow });
  writeMovie({ paths, outputFile, slugFile, mainSlugArg, season: seasonNum || 1, seriesTitle, posterUrl, tmdbShow, tracks });

  console.log('\n🎉 เสร็จสิ้น!');
  console.log(`   ไฟล์: ${outputFile}`);
}

module.exports = { runMv18kMovie };
