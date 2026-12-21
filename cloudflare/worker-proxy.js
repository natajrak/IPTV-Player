// Cloudflare Worker — HLS Proxy
// Deploy: https://dash.cloudflare.com
// Worker name: shy-haze-2452
// Live URL: https://shy-haze-2452.natajrak-p.workers.dev/
//
// Usage:
//   https://shy-haze-2452.natajrak-p.workers.dev/?url={encoded_url}&referer={encoded_referer}
//   (&origin={encoded_origin} — ใส่เฉพาะแหล่งที่ต้องการ Origin จริงๆ ปกติไม่ต้อง)
//
// Example (kurokamii / akuma-player):
//   https://shy-haze-2452.natajrak-p.workers.dev/?url=https%3A%2F%2Ffiles.akuma-player.xyz%2Fview%2F{uuid}&referer=https%3A%2F%2Fakuma-player.xyz
//
// Features:
//   - CORS bypass (fetch server-side จาก CF edge)
//   - m3u8 URL rewrite: absolute / protocol-relative (//) / relative path (/) + URI="..." attrs
//     ยกเว้น DIRECT_HOSTS (CDN ที่เปิด CORS อยู่แล้ว) → ปล่อย URL ตรง ไม่ห่อ worker
//   - Binary passthrough สำหรับ TS segments
//   - รองรับ Referer spoofing (Origin **ไม่ส่งโดยอัตโนมัติ** — ต้องขอผ่าน &origin=
//     เพราะบาง CDN เช่น main.108player.com คืน body ว่างทันทีที่เจอ Origin)
//   - **Range simulation** (206 Partial Content) — fetch ก้อนเต็มแล้ว slice ส่งเฉพาะช่วง
//   - **CF edge cache** (cacheTtl=86400) ลด upstream fetch ซ้ำๆ
//   - **Streaming pass-through** สำหรับ binary GET ที่ไม่มี Range (first-byte ถึง client ทันที ไม่ต้องรอ buffer ทั้งก้อน)
//   - **Playlist pre-warm** — เมื่อ m3u8 ถูก fetch, fire-and-forget โหลด 40 segments แรกเข้า CF cache ล่วงหน้า
//   - **Resolver endpoints** /resolve/<name>?url= — รับ ep page URL คืน fresh signed stream URL
//     (สำหรับเว็บที่ stream URL หมดอายุเร็ว เช่น anifume — เก็บ ep URL ใน playlist แทน stream URL,
//      client เรียก resolver ก่อน play เพื่อได้ signature ใหม่ ต่อรอบ)

// UA เดียวกันทุก upstream request ของ proxy — บางแหล่ง (GetPlayer/torbo007) ผูก token กับ UA + IP ของผู้ขอ
const PROXY_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36";

const PRE_WARM_SEGMENT_LIMIT = 40; // ภายใต้ subrequest limit ของ CF Workers Free tier (50/invocation)

// CDN hosts ที่เปิด CORS (ACAO: *) อยู่แล้ว และเสิร์ฟวิดีโอเป็นไฟล์เดียวทั้งเรื่องระดับ GB
// ผ่าน EXT-X-BYTERANGE (เช่น akuma-cdn ไฟล์ 4GB+) — ห้ามห่อผ่าน worker:
//   1. Range simulation ของ worker ต้อง buffer ก้อนเต็ม → ชน memory limit 128MB → 503
//   2. pre-warm จะพยายามโหลดไฟล์เต็มซ้ำๆ (URL เดิมทุกบรรทัดใน playlist แบบ BYTERANGE)
// ให้ browser ยิง Range ตรงไป CDN เอง (CORS ผ่านอยู่แล้ว) — key/manifest ยังผ่าน worker ตามเดิม
// CDN segment ของ fairyanime (fa-newNN[-x].top, aniNN.top) เปิด CORS และไม่เช็ค referer เช่นกัน
// segment ขนาดหลาย MB ที่ส่งผ่าน worker ถูกตัดกลางทางบ่อย (seek แล้วค้าง) → ให้ browser โหลดตรง
// tiktokcdn.com = segment ของ player torbo007.com (GetPlayer รุ่น token) ปลอมเป็นรูป .image ~1.6MB เปิด CORS ไม่เช็ค referer
// avxtube-N.xyz, vh012.xyz = segment ของ vdohide player (kserietv) เปิด CORS ไม่เช็ค referer
//   ห้ามเหมาเป็น vh0NN — vh002.xyz (9nung) ตอบ 403 เมื่อไม่มี referer ของหน้า embed ต้องผ่าน worker
const DIRECT_HOSTS = /(^|\.)(akuma-cdn(-\d+)?\.xyz|fa-new\d+(-[a-z])?\.top|ani\d+\.top|tiktokcdn\.com|avxtube-\d+\.xyz|vh012\.xyz)$/i;

// segment host ที่ต้องผ่าน worker (ไม่มี CORS) แต่ชิ้นใหญ่ ~10MB — ไม่ pre-warm ด้วยเหตุผลเดียวกับ zmdb
// r2.torbo007.com = segment ของ player dohd007.com (goseries4k)
const NO_WARM_HOSTS = /(^|\.)r2\.torbo007\.com$/i;

// zmdb.net (fullhd-24): gateway g.zmdb.net เสิร์ฟเฉพาะ playlist (master มี token ในพาธ, playlist ย่อยมี sig+exp)
// ส่วน segment/init (.bin) gateway ตอบ 403 เสมอ — player ของเว็บย้าย host ไป CDN ตาม playback-routing.json
// (คนละ cluster ต่อ gw_enc: o1 → lb.cdn-osxpsmd000N.space, o4 → lbN.odyssey-cdn.com เป็นต้น)
// แล้วตัด gw_enc/sig ทิ้ง — CDN ไม่เช็ค sig แต่บล็อกทุก request ที่มี Origin ไม่ใช่ zmdb.net → ยังต้องผ่าน worker
const ZMDB_GATEWAY_HOST = /^g\.zmdb\.net$/i;
const ZMDB_ROUTING_URL = "https://g.zmdb.net/hls/playback-routing.json";
const ZMDB_MEDIA_PATH = /^\/hls\/[a-f0-9]{24}\/.+\.(bin|m4s|mp4|ts|aac|vtt|key)$/i;

/** host CDN ตัวแรกตาม PATHWAY-PRIORITY ของ playback-routing (TTL 300) — null = หาไม่ได้ ปล่อย URL เดิม */
async function resolveZmdbCdnHost(gwEnc, headers) {
  try {
    const u = new URL(ZMDB_ROUTING_URL);
    if (gwEnc) u.searchParams.set("gw_enc", gwEnc);
    const res = await fetch(u.toString(), { headers, cf: { cacheTtl: 300, cacheEverything: true } });
    if (!res.ok) return null;
    const routing = await res.json();
    const clones = new Map((routing["PATHWAY-CLONES"] || []).map((c) => [c.ID, c["URI-REPLACEMENT"]?.HOST]));
    for (const id of routing["PATHWAY-PRIORITY"] || []) {
      const host = clones.get(id);
      if (host) return host;
    }
    return null;
  } catch (_) {
    return null;
  }
}

/** URL ของ segment บน gateway zmdb → URL เดียวกันบน CDN (ไม่ใช่ media หรือไม่มี cdnHost คืนค่าเดิม) */
function remapZmdbMedia(absUrl, cdnHost) {
  if (!cdnHost) return absUrl;
  try {
    const u = new URL(absUrl);
    if (!ZMDB_GATEWAY_HOST.test(u.hostname) || !ZMDB_MEDIA_PATH.test(u.pathname)) return absUrl;
    u.hostname = cdnHost;
    u.searchParams.delete("gw_enc");
    u.searchParams.delete("sig");
    return u.toString();
  } catch (_) {
    return absUrl;
  }
}

/** JSON response helper สำหรับ resolver endpoints */
function jsonResponse(body, status = 200, cacheSec = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": cacheSec > 0 ? `public, max-age=${cacheSec}` : "no-cache",
    },
  });
}

// ─── Resolvers: ep page URL → fresh signed stream URL ───
// คืน { stream: string } | { error: string }

// Retry on transient 403/429/5xx (CF Worker IPs ถูก rate-limit สุ่มที่ anifume + อื่นๆ)
const RESOLVER_RETRY_STATUSES = new Set([403, 408, 425, 429, 500, 502, 503, 504]);
const RESOLVER_MAX_ATTEMPTS = 4;
const RESOLVER_RETRY_DELAYS_MS = [200, 600, 1200]; // ก่อน attempt 2, 3, 4

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url, options, label = "request") {
  let lastErr;
  for (let attempt = 1; attempt <= RESOLVER_MAX_ATTEMPTS; attempt++) {
    try {
      const r = await fetch(url, options);
      if (r.ok) return r;
      if (!RESOLVER_RETRY_STATUSES.has(r.status)) {
        throw new Error(`${label} HTTP ${r.status}`);
      }
      lastErr = new Error(`${label} HTTP ${r.status}`);
    } catch (e) {
      lastErr = e;
    }
    if (attempt < RESOLVER_MAX_ATTEMPTS) {
      await sleep(RESOLVER_RETRY_DELAYS_MS[attempt - 1] || 1500);
    }
  }
  throw lastErr || new Error(`${label} failed after ${RESOLVER_MAX_ATTEMPTS} attempts`);
}

// Like fetchWithRetry but for proxy passthrough — returns the last Response (or
// a synthesized 502) instead of throwing, so 4xx/5xx still pass through to client.
async function fetchProxyWithRetry(url, options) {
  let lastResp = null;
  let lastErr  = null;
  for (let attempt = 1; attempt <= RESOLVER_MAX_ATTEMPTS; attempt++) {
    try {
      const r = await fetch(url, options);
      // Success or non-retryable status → return immediately (pass 404/416/etc through)
      if (r.ok || !RESOLVER_RETRY_STATUSES.has(r.status)) return r;
      lastResp = r;
    } catch (e) {
      lastErr = e;
    }
    if (attempt < RESOLVER_MAX_ATTEMPTS) {
      await sleep(RESOLVER_RETRY_DELAYS_MS[attempt - 1] || 1500);
    }
  }
  // All attempts exhausted — return last retryable response if any
  if (lastResp) return lastResp;
  return new Response(`Upstream fetch failed: ${lastErr?.message || "unknown"}`, {
    status: 502,
    headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain" },
  });
}

// Sites backed by akuma-stream (kurokamii + anime-hdzero, as of Dec 2025) share this resolver.
//   - Old (akuma-player.xyz): cur.player_url = /play/{uuid} → stable files.akuma-player.xyz/view/{uuid}
//   - New (app./control.akuma-stream.com): cur.player_url = /watch/{uuid} → page has
//     /api/manifest/{uuid}/master.m3u8?token=... (HMAC-signed, expires)
//     เนื้อหากระจายหลาย host — Referer ตอน fetch จึงต้องคิดจาก playerUrl เอง
// Flow: take the watch URL → fetch → extract signed m3u8 path → wrap in our CF proxy
// (so the browser doesn't deal with CORS / referer for akuma-stream).
async function resolveAkumaStream(playerUrl, { workerOrigin }) {
  // Referer ต้องตรงกับ host ของ watch page เอง — เว็บกระจายเนื้อหาหลาย host
  // (app./control.akuma-stream.com) และแต่ละตัวตอบ 403 "Embedding not allowed"
  // ถ้า referer เป็นของ host อื่น → หา manifest ไม่เจอ → resolver คืน 502
  const origin = new URL(playerUrl).origin;
  const headers = {
    "User-Agent": PROXY_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Referer": origin + "/",
  };
  const resp = await fetchWithRetry(playerUrl, { headers, redirect: "follow" }, "akuma-stream player");
  const html = await resp.text();
  const m = html.match(/src\s*=\s*["']?(\/api\/manifest\/[^"']+\.m3u8\?[^"'\s]+)/i);
  if (!m) throw new Error("ไม่พบ manifest URL ใน watch page");
  const m3u8 = origin + m[1];
  const wrapped = `${workerOrigin}/?url=${encodeURIComponent(m3u8)}&referer=${encodeURIComponent(origin + "/")}`;
  return { stream: wrapped };
}

/**
 * zmdb.net (fullhd-24): master URL มี token ในพาธที่หมดอายุภายในวัน (เก็บถาวรไม่ได้)
 * playlist เก็บ https://zmdb.net/embed?id=N&type=movie (series: &type=tv&season=S&episode=E) + resolver:"zmdb"
 * แล้วขอ master สดตอนเล่น:
 *   bootstrap → linkToken → links (เลือก พากย์ไทย หรือ ซับไทย ถ้า embed URL มี lang=sub) → /api/video/{24hex} → hlsUrl → ห่อ worker
 *   type=tv ต้องส่ง season+episode ไปกับ links ด้วย (ไม่ส่ง API ตอบ "season and episode required")
 *   ซับไทย: asset ที่ audio แยก track ให้ player เลือกเสียงต้นฉบับ + subtitle ไทย เอง — fetch script ตรวจตอน fetch แล้ว
 */
const ZMDB_API_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept": "application/json, */*",
  "Referer": "https://zmdb.net/",
};
async function resolveZmdb(embedUrl, { workerOrigin }) {
  const embed = new URL(embedUrl);
  if (!/(^|\.)zmdb\.net$/i.test(embed.hostname)) throw new Error("ไม่ใช่ URL ของ zmdb.net");
  const id = embed.searchParams.get("id");
  if (!id) throw new Error("embed URL ไม่มี id");
  const params = { id, type: embed.searchParams.get("type") || "movie" };
  for (const key of ["season", "episode"]) {
    const v = embed.searchParams.get(key);
    if (v) params[key] = v;
  }
  const q = new URLSearchParams(params).toString();
  const api = `${embed.origin}/api`;

  const boot = await (await fetchWithRetry(`${api}/embed/bootstrap?${q}`, { headers: ZMDB_API_HEADERS }, "zmdb bootstrap")).json();
  if (!boot?.success || !boot.linkToken) throw new Error(boot?.error || "bootstrap ไม่มี linkToken");

  const links = await (await fetchWithRetry(`${api}/embed/links?${q}`, {
    headers: { ...ZMDB_API_HEADERS, Authorization: `Bearer ${boot.linkToken}` },
  }, "zmdb links")).json();
  const language = embed.searchParams.get("lang") === "sub" ? "ซับไทย" : "พากย์ไทย";
  const link = (links?.playerEmbedLinks || []).find((l) => l.language === language && l.embedUrl);
  if (!link) throw new Error(links?.error || `ไม่มีลิงก์ ${language}`);
  const playId = (link.embedUrl.match(/\/play\/([a-f0-9]{24})(?:[/?]|$)/i) || [])[1];
  if (!playId) throw new Error(`รูปแบบ embedUrl ไม่รู้จัก: ${link.embedUrl}`);

  const video = await (await fetchWithRetry(`${api}/video/${playId}`, { headers: ZMDB_API_HEADERS }, "zmdb video")).json();
  const master = video?.data?.hlsUrl;
  if (!video?.success || !master) throw new Error(video?.error || "video ไม่มี hlsUrl");
  return { stream: `${workerOrigin}/?url=${encodeURIComponent(master)}&referer=${encodeURIComponent(embed.origin + "/")}` };
}

/**
 * GetPlayer (dohd007.com / torbo007.com — player ของ goseries4k): playlist เก็บ
 *   https://{host}/embed/{md5}?parent={โดเมนเว็บแม่} + resolver:"getplayer"
 * รุ่น token (torbo007): POST /api/tokenplay {md5,parent} → stream_id+token+expires+session_id (อายุ ~120 นาที)
 *   → /api/stream/{stream_id}/index.m3u8?token=&expires=&parent=&sid=
 *   token ผูกกับ UA ("Invalid Client Fingerprint") และ IP ("Invalid signature") ของผู้ขอ
 *   → resolver คืนค่าเป็น proxy URL ของ embed เอง แล้วให้ proxy ขอ token + โหลด m3u8 ใน invocation เดียวกัน (UA/IP เดียวกัน)
 * รุ่นเก่า (dohd007): tokenplay ตอบ 404 → GET /api/v2/stream/{md5}?parent= → stream_id คงที่ ไม่มี token
 * m3u8/key ของทั้งคู่รับเฉพาะ Referer ของ player host เอง และห้ามมี Origin
 */
const GETPLAYER_EMBED = /^https:\/\/(?:[a-z0-9-]+\.)?(?:dohd007|torbo007)\.com\/embed\/[a-f0-9]{32}(?:[?#]|$)/i;

/** @returns {Promise<{ master: string, referer: string }>} m3u8 URL สด + Referer ที่ต้องใช้โหลดมัน */
async function getPlayerMaster(embedUrl) {
  const embed = new URL(embedUrl);
  if (!GETPLAYER_EMBED.test(embedUrl)) throw new Error("ไม่ใช่ embed URL ของ GetPlayer (dohd007/torbo007)");
  const md5 = embed.pathname.slice("/embed/".length).toLowerCase();
  const parent = embed.searchParams.get("parent") || "goseries4k.com";
  const referer = `${embed.origin}/embed/${md5}`;
  const headers = { "User-Agent": PROXY_UA, "Accept": "application/json, */*", "Referer": referer };

  const tok = await fetch(`${embed.origin}/api/tokenplay`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
    body: JSON.stringify({ md5, parent }),
  });
  if (tok.ok) {
    const t = await tok.json();
    if (!t?.stream_id || !t.token) throw new Error(t?.error || "tokenplay ไม่มี stream_id/token");
    const q = new URLSearchParams({ token: t.token, expires: String(t.expires ?? ""), parent, sid: t.session_id || "" });
    return { master: `${embed.origin}/api/stream/${t.stream_id}/index.m3u8?${q}`, referer };
  }
  if (tok.status !== 404) throw new Error(`getplayer tokenplay HTTP ${tok.status}`);
  const cfgUrl = `${embed.origin}/api/v2/stream/${md5}?parent=${encodeURIComponent(parent)}&_=${Date.now()}`;
  const cfg = await (await fetchWithRetry(cfgUrl, { headers }, "getplayer config")).json();
  if (!/^[a-f0-9]{64}$/i.test(cfg?.stream_id || "")) throw new Error(cfg?.message || "config ไม่มี stream_id");
  return { master: `${embed.origin}/api/stream/${cfg.stream_id}/index.m3u8`, referer };
}

async function resolveGetPlayer(embedUrl, { workerOrigin }) {
  if (!GETPLAYER_EMBED.test(embedUrl)) throw new Error("ไม่ใช่ embed URL ของ GetPlayer (dohd007/torbo007)");
  const embed = new URL(embedUrl);
  const referer = `${embed.origin}${embed.pathname}`;
  return { stream: `${workerOrigin}/?url=${encodeURIComponent(embedUrl)}&referer=${encodeURIComponent(referer)}` };
}

const RESOLVERS = {
  kurokamii: resolveAkumaStream,
  "anime-hdzero": resolveAkumaStream,
  zmdb: resolveZmdb,
  getplayer: resolveGetPlayer,
  // anifume sits behind Cloudflare and rejects "naked" Worker requests with 403 unless we
  // send a full browser-shaped header set (Sec-Fetch-*, sec-ch-ua-*, Accept-Language, etc.).
  async anifume(epUrl) {
    const epHeaders = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
      "Accept-Language": "th-TH,th;q=0.9,en-US;q=0.8,en;q=0.7",
      "Accept-Encoding": "gzip, deflate, br",
      "Referer": "https://anifume.com/",
      "sec-ch-ua": '"Chromium";v="131", "Not_A Brand";v="24"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-User": "?1",
      "Upgrade-Insecure-Requests": "1",
    };
    const epResp = await fetchWithRetry(epUrl, { headers: epHeaders, redirect: "follow" }, "ep page");
    const epHtml = await epResp.text();
    const iframeRe = /<iframe[^>]+src="(https?:\/\/[^"]*anifume\.com\/player[^"]*)"/i;
    let iframeUrl = epHtml.match(iframeRe)?.[1];
    if (!iframeUrl) {
      /** หน้าแบบใหม่ (พ.ย. 2026): player ถูกโหลดผ่าน $.ajax ตัวแรก (mainv) — endpoint ตอบเฉพาะเมื่อมี X-Requested-With */
      const ajaxMatch = epHtml.match(/\burl:\s*"(\/[^"]+\?u=[^"]+)"/);
      if (!ajaxMatch) throw new Error("ไม่พบ iframe / ajax player ใน ep page");
      const ajaxResp = await fetchWithRetry(
        new URL(ajaxMatch[1], epUrl).href,
        {
          headers: {
            ...epHeaders,
            "Accept": "*/*",
            "Referer": epUrl,
            "X-Requested-With": "XMLHttpRequest",
            "Sec-Fetch-Dest": "empty",
            "Sec-Fetch-Mode": "cors",
          },
          redirect: "follow",
        },
        "player ajax",
      );
      iframeUrl = (await ajaxResp.text()).match(iframeRe)?.[1];
      if (!iframeUrl) throw new Error("ไม่พบ iframe player ใน ajax response");
    }

    const playerResp = await fetchWithRetry(
      iframeUrl,
      { headers: { ...epHeaders, "Referer": epUrl }, redirect: "follow" },
      "iframe",
    );
    const playerHtml = await playerResp.text();
    const fileMatch = playerHtml.match(/"file"\s*:\s*"([^"]+)"/);
    if (!fileMatch) throw new Error('ไม่พบ "file" ใน iframe');
    return { stream: fileMatch[1].replace(/\\\//g, "/") };
  },
};

export default {
  async fetch(request, _env, ctx) {
    const url = new URL(request.url);
    const { searchParams } = url;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        },
      });
    }

    // ─── Resolver routes: /resolve/<name>?url=<ep_url> ───
    // ตัวอย่าง: /resolve/anifume?url=https%3A%2F%2Fanifume.com%2F29047%2FAccel-World-01
    const resolverMatch = url.pathname.match(/^\/resolve\/([a-z0-9-]+)$/i);
    if (resolverMatch) {
      const name = resolverMatch[1].toLowerCase();
      const epUrl = searchParams.get("url");
      const fn = RESOLVERS[name];
      if (!fn) return jsonResponse({ error: `unknown resolver: ${name}` }, 400);
      if (!epUrl) return jsonResponse({ error: "missing ?url=" }, 400);
      try {
        const workerOrigin = new URL(request.url).origin;
        const result = await fn(epUrl, { workerOrigin });
        return jsonResponse(result, 200, /*cacheSec=*/ 1800);
      } catch (e) {
        return jsonResponse({ error: String(e.message || e) }, 502);
      }
    }

    let targetUrl = searchParams.get("url");
    let referer   = searchParams.get("referer") || "";

    if (!targetUrl) {
      return new Response("Missing ?url=", { status: 400 });
    }

    // GetPlayer embed URL → ขอ token แล้วโหลด m3u8 ใน invocation เดียวกัน (token ผูกกับ UA+IP ผู้ขอ)
    if (GETPLAYER_EMBED.test(targetUrl)) {
      try {
        ({ master: targetUrl, referer } = await getPlayerMaster(targetUrl));
      } catch (e) {
        return new Response(`getplayer: ${e.message || e}`, { status: 502, headers: { "Access-Control-Allow-Origin": "*" } });
      }
    }

    const upstreamHeaders = {
      "User-Agent": PROXY_UA,
      "Referer": referer,
      "Accept": "*/*",
    };
    // **ห้ามใส่ Origin โดยอัตโนมัติ** — proxy ฝั่ง server ไม่ใช่ browser การมี Origin
    // ทำให้ CDN มองเป็น cross-origin request แล้วบล็อก เช่น main.108player.com
    // คืน 200 body ว่าง ทันทีที่เจอ Origin (Referer อย่างเดียวได้ปกติ)
    // ถ้าแหล่งไหนต้องการจริงๆ ส่ง &origin= มาเองได้
    const originParam = searchParams.get("origin");
    if (originParam) upstreamHeaders["Origin"] = originParam;

    // CF edge cache: ลด upstream fetch ซ้ำๆ ตอน AVPlayer ทำ Range scrubbing
    // Retry on transient 403/429/5xx — สำคัญสำหรับ CF-on-CF traffic ที่ถูก rate-limit สุ่ม
    // (เช่น akuma-stream / maimeorder ที่ดูว่า request มาจาก CF Worker → ตอบ 503)
    // ใช้ fetchProxyWithRetry → pass-through 4xx ที่ไม่ใช่ retryable ทันที, retry 5xx/429/403
    //
    // **HLS playlist (.m3u8/.txt) ไม่ cache** — เพราะ:
    //  1. ขนาดเล็ก (< 1KB) cache ไม่คุ้ม
    //  2. ถ้า upstream chunked response transient ส่งกลับ empty → CF cache ค้าง empty ทั้ง 24 ชม.
    //     ทำให้ตอนนั้นเล่นไม่ได้เลย (เคยเกิดกับ gg-player.xyz/cdn/hls/.../master.txt)
    // Segments (.ts/.m4s) ยัง cache ปกติเพราะใหญ่ + ไม่มีปัญหาเดิม
    const isHlsPlaylist = /\.(m3u8|txt)(\?|$)/i.test(targetUrl);
    const upstreamOptions = {
      headers: upstreamHeaders,
      redirect: "follow",
      cf: isHlsPlaylist ? {} : { cacheTtl: 86400, cacheEverything: true },
    };
    const resp = await fetchProxyWithRetry(targetUrl, upstreamOptions);
    const contentType   = resp.headers.get("content-type") || "";
    const workerOrigin  = new URL(request.url).origin;

    // ─── Peek first chunk to detect HLS without consuming full body ───
    // ใช้ tee เพื่อให้ branch หนึ่งอ่าน first chunk, อีก branch ยังเป็น stream เต็มให้ส่งต่อ
    const reader = resp.body.getReader();
    const { value: firstChunk, done: firstDone } = await reader.read();

    if (!firstChunk) {
      // Empty body (e.g. 204) — pass through
      return new Response(null, {
        status: resp.status,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-cache",
        },
      });
    }

    const peek  = new TextDecoder().decode(firstChunk.slice(0, Math.min(16, firstChunk.length))).trimStart();
    const isHls = peek.startsWith("#EXTM3U") || peek.startsWith("#EXT-X-");
    // CDN บางแห่ง (เช่น cdn2.maimeorder.com) detect CF Worker IP แล้วห่อ m3u8
    // ใน JSON `{"p":"base64(m3u8)"}` เพื่อ break direct proxy. ต้อง unwrap ฝั่ง worker.
    const isJsonWrappedHls = peek.startsWith('{"p":"');

    const requestRange = request.headers.get("Range");
    const isHead       = request.method === "HEAD";

    // upstream ตอบ error ที่ไม่ใช่ HLS (เช่น GetPlayer 404 "กำลังประมวลผล") → ส่ง status เดิมกลับ ห้าม cache
    // ไม่งั้น path ด้านล่างจะตอบ 200 + max-age=86400 แล้ว browser จำ body error ไว้ทั้งวันบน URL ที่คงที่
    if (!resp.ok && !isHls && !isJsonWrappedHls) {
      const errBody = isHead ? null : await readBodyOrEmpty(reader, null, firstChunk, firstDone);
      return new Response(errBody, {
        status: resp.status,
        headers: {
          "Content-Type": contentType || "text/plain; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        },
      });
    }

    // ต้องอ่านทั้งหมดถ้า: เป็น m3u8 (ต้อง rewrite), JSON wrapped (ต้อง decode), Range, หรือ HEAD
    const needFullBuffer = isHls || isJsonWrappedHls || requestRange != null || isHead;

    // ─── Path A: ต้อง buffer ทั้งก้อน (HLS / Range / HEAD) ───
    // body ที่ได้สั้นกว่า Content-Length (upstream/CF ปิด stream ก่อนครบแบบไม่ error) → fetch ใหม่ทั้งก้อน
    // ครบรอบแล้วยังสั้น ตอบ 502 แทนการส่งไฟล์ขาด (client จะ retry เอง)
    if (needFullBuffer) {
      let expected = expectedBodyLength(resp);
      let merged = await readBodyOrEmpty(reader, expected, firstChunk, firstDone);
      let shortLen = merged.length;
      for (let attempt = 1; merged && isShortBody(merged, expected) && attempt < FULL_BODY_ATTEMPTS; attempt++) {
        shortLen = merged.length;
        merged = null;
        await sleep(FULL_BODY_RETRY_DELAY_MS * attempt);
        const again = await fetchProxyWithRetry(targetUrl, upstreamOptions);
        if (!again.ok || !again.body) break;
        expected = expectedBodyLength(again);
        merged = await readBodyOrEmpty(again.body.getReader(), expected);
      }
      if (!merged || isShortBody(merged, expected)) {
        return new Response(`Upstream body truncated: ${merged ? merged.length : shortLen}/${expected}`, {
          status: 502,
          headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain", "Cache-Control": "no-store" },
        });
      }
      const buffer = merged.buffer;

      // ─── HLS playlist (incl. JSON-wrapped): rewrite URLs + pre-warm cache ───
      if (isHls || isJsonWrappedHls) {
        let body = new TextDecoder("utf-8").decode(buffer);

        // Unwrap JSON `{"p":"base64(m3u8)"}` (CDN anti-scrape protection)
        if (isJsonWrappedHls) {
          try {
            const wrapped = JSON.parse(body);
            if (!wrapped || typeof wrapped.p !== "string") throw new Error("missing wrapped.p");
            const decodedBytes = Uint8Array.from(atob(wrapped.p), (c) => c.charCodeAt(0));
            body = new TextDecoder("utf-8").decode(decodedBytes);
          } catch (e) {
            return new Response(`JSON unwrap failed: ${e.message}`, {
              status: 502,
              headers: { "Access-Control-Allow-Origin": "*" },
            });
          }
          if (!body.trimStart().startsWith("#EXTM3U")) {
            return new Response("unwrapped body is not m3u8", {
              status: 502,
              headers: { "Access-Control-Allow-Origin": "*" },
            });
          }
        }

        const targetParsed = new URL(targetUrl);
        const baseOrigin   = targetParsed.origin;
        const baseDir      = targetUrl.substring(0, targetUrl.lastIndexOf("/") + 1);
        const zmdbCdnHost  = ZMDB_GATEWAY_HOST.test(targetParsed.hostname)
          ? await resolveZmdbCdnHost(targetParsed.searchParams.get("gw_enc"), upstreamHeaders)
          : null;

        const toAbs = (uri) => {
          if (/^https?:\/\//.test(uri))  return remapZmdbMedia(uri, zmdbCdnHost);
          if (uri.startsWith("//"))      return remapZmdbMedia("https:" + uri, zmdbCdnHost);
          if (uri.startsWith("/"))       return remapZmdbMedia(baseOrigin + uri, zmdbCdnHost);
          return remapZmdbMedia(baseDir + uri, zmdbCdnHost);
        };
        const isDirectHost = (abs) => {
          try { return DIRECT_HOSTS.test(new URL(abs).hostname); } catch (_) { return false; }
        };
        const rewriteUri = (uri) => {
          const abs = toAbs(uri);
          if (isDirectHost(abs)) return abs;
          const enc = encodeURIComponent(abs);
          const ref = encodeURIComponent(referer);
          return `${workerOrigin}/?url=${enc}&referer=${ref}`;
        };

        // เก็บ absolute upstream URLs สำหรับ pre-warm (ยกเว้น direct hosts)
        const upstreamUrls = [];
        // segment ของ zmdb (4K ~6–10MB/ชิ้น) ไม่ pre-warm: 40 ชิ้นพร้อมกันเกิน memory limit 128MB
        const isZmdbCdn = (abs) => {
          try { return !!zmdbCdnHost && new URL(abs).hostname === zmdbCdnHost; } catch (_) { return false; }
        };
        const isNoWarmHost = (abs) => {
          try { return NO_WARM_HOSTS.test(new URL(abs).hostname); } catch (_) { return false; }
        };
        const collectForWarm = (abs) => {
          if (!isDirectHost(abs) && !isZmdbCdn(abs) && !isNoWarmHost(abs)) upstreamUrls.push(abs);
        };

        body = body.split("\n").map(line => {
          const t = line.trim();
          if (!t) return line;
          // Comment-tag lines ที่อาจมี URI="..." (EXT-X-MAP/KEY/MEDIA/I-FRAME-STREAM-INF/SESSION-DATA/SESSION-KEY/PART)
          if (t.startsWith("#")) {
            // Content steering ให้ client สลับ host ของ segment เองตาม JSON (PATHWAY-CLONES / URI-REPLACEMENT)
            // แต่ URL ในนี้ถูกห่อเป็น worker URL แล้ว การสลับ host จะชี้ผิดที่ — ตัดทิ้งให้เล่นตาม URL ที่ rewrite ไว้
            if (t.startsWith("#EXT-X-CONTENT-STEERING:")) return null;
            if (/URI="[^"]+"/.test(t)) {
              return line.replace(/URI="([^"]+)"/g, (_, uri) => {
                collectForWarm(toAbs(uri));
                return `URI="${rewriteUri(uri)}"`;
              });
            }
            return line;
          }
          // Plain URI line (segment or sub-playlist)
          collectForWarm(toAbs(t));
          return rewriteUri(t);
        }).filter((line) => line !== null).join("\n");

        // Pre-warm: fire-and-forget โหลด segments แรกเข้า CF cache
        // ใช้ ctx.waitUntil เพื่อให้ background tasks ทำงานต่อหลัง response ถูกส่งไปแล้ว
        if (ctx && typeof ctx.waitUntil === "function" && upstreamUrls.length > 0) {
          const toWarm = upstreamUrls.slice(0, PRE_WARM_SEGMENT_LIMIT);
          ctx.waitUntil(Promise.all(
            toWarm.map(u =>
              fetch(u, {
                headers: upstreamHeaders,
                redirect: "follow",
                cf: { cacheTtl: 86400, cacheEverything: true },
              })
                .then(r => r.arrayBuffer())  // consume body to ensure CF caches it
                .catch(() => {})              // ignore individual failures
            )
          ));
        }

        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.apple.mpegurl",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-cache",
          },
        });
      }

      // ─── Binary: HEAD or Range ───
      const totalLength = buffer.byteLength;
      const bytes       = new Uint8Array(buffer);
      const resolvedType = detectMediaType(bytes, contentType);
      const respHeaders = {
        "Content-Type": resolvedType,
        "Access-Control-Allow-Origin": "*",
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=86400",
      };

      if (isHead) {
        respHeaders["Content-Length"] = String(totalLength);
        return new Response(null, { status: 200, headers: respHeaders });
      }

      // GET with Range: slice
      const m = /^bytes=(\d*)-(\d*)$/.exec(requestRange.trim());
      if (m) {
        const start = m[1] === "" ? 0 : parseInt(m[1], 10);
        const end   = m[2] === "" ? totalLength - 1 : Math.min(parseInt(m[2], 10), totalLength - 1);
        if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < totalLength) {
          const slice = buffer.slice(start, end + 1);
          respHeaders["Content-Range"]  = `bytes ${start}-${end}/${totalLength}`;
          respHeaders["Content-Length"] = String(slice.byteLength);
          return new Response(slice, { status: 206, headers: respHeaders });
        }
        respHeaders["Content-Range"] = `bytes */${totalLength}`;
        return new Response(null, { status: 416, headers: respHeaders });
      }
      // Range header รูปแบบไม่ตรง spec → fall through ส่งก้อนเต็ม
      respHeaders["Content-Length"] = String(totalLength);
      return new Response(buffer, { status: 200, headers: respHeaders });
    }

    // ─── Path B: Streaming pass-through (Binary GET, ไม่มี Range) ───
    // First-byte ถึง client ทันทีโดยไม่ต้องรอ buffer ทั้งก้อน
    const resolvedType = detectMediaType(firstChunk, contentType);
    const streamHeaders = {
      "Content-Type": resolvedType,
      "Access-Control-Allow-Origin": "*",
      "Accept-Ranges": "bytes",
      "Cache-Control": "public, max-age=86400",
    };

    // รู้ความยาว → FixedLengthStream ให้ client ได้ Content-Length จริง (ReadableStream ธรรมดา runtime ตัด header ทิ้ง)
    // ถ้า upstream จบก่อนครบ ต่อด้วย Range 1 ครั้ง ไม่ครบอีก = abort → client เห็นเป็น network error
    // (ไม่งั้น browser ถือว่าไฟล์ขาดคือไฟล์ครบ → decode error + ค้างใน cache 1 วัน)
    const expectedLen = expectedBodyLength(resp);
    if (expectedLen) {
      const { readable, writable } = new FixedLengthStream(expectedLen);
      ctx.waitUntil(pipeExactLength({
        reader, firstChunk, firstDone, writable, expectedLen,
        resume: (from) => fetch(targetUrl, {
          headers: { ...upstreamHeaders, "Range": `bytes=${from}-` },
          redirect: "follow",
        }),
      }));
      return new Response(readable, {
        status: 200,
        headers: { ...streamHeaders, "Content-Length": String(expectedLen) },
      });
    }

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(firstChunk);
        if (firstDone) controller.close();
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else      controller.enqueue(value);
        } catch (err) {
          controller.error(err);
        }
      },
      cancel(reason) {
        try { reader.cancel(reason); } catch (_) {}
      },
    });

    return new Response(stream, {
      status: 200,
      headers: streamHeaders,
    });
  },
};

const FULL_BODY_ATTEMPTS = 3;
const FULL_BODY_RETRY_DELAY_MS = 300;

/** ความยาว body ที่ต้องได้ — ใช้ได้เฉพาะ 2xx ที่ไม่ถูกบีบอัด (runtime คลาย gzip ให้ → content-length เป็นของก้อนบีบอัด) */
function expectedBodyLength(resp) {
  if (!resp.ok || resp.headers.get("content-encoding")) return 0;
  const n = parseInt(resp.headers.get("content-length") || "", 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isShortBody(bytes, expected) {
  return expected > 0 && bytes.length < expected;
}

async function readAllBytes(reader, firstChunk = null, firstDone = false) {
  const chunks = firstChunk ? [firstChunk] : [];
  let total = firstChunk ? firstChunk.length : 0;
  if (!firstDone) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.length; }
  return merged;
}

/** รู้ความยาว (expected > 0) แล้วอ่าน error กลางทาง → คืน body ว่าง ให้ถือเป็นไฟล์ขาดแล้ว fetch ใหม่ ไม่รู้ความยาว → throw เหมือนเดิม */
async function readBodyOrEmpty(reader, expected, firstChunk = null, firstDone = false) {
  try {
    return await readAllBytes(reader, firstChunk, firstDone);
  } catch (err) {
    if (expected > 0) return new Uint8Array(0);
    throw err;
  }
}

/**
 * ส่ง body ลง FixedLengthStream ให้ครบ expectedLen พอดี
 * upstream จบก่อนครบ (หรืออ่าน error) → resume(from) ขอส่วนที่เหลือด้วย Range 1 ครั้ง
 * ยังไม่ครบ / ได้เกิน / Content-Range ไม่ตรง → abort writable (client ได้ network error ไม่ใช่ไฟล์ขาด)
 */
async function pipeExactLength({ reader, firstChunk, firstDone, writable, expectedLen, resume }) {
  const writer = writable.getWriter();
  let received = 0;
  const write = async (chunk) => {
    if (received + chunk.length > expectedLen) throw new Error(`body longer than ${expectedLen}`);
    received += chunk.length;
    await writer.write(chunk);
  };
  /** อ่านจนครบหรือ upstream จบ — tolerateReadError: upstream อ่าน error ถือเป็นจบก่อนครบ (ไปต่อด้วย resume) */
  const drain = async (r, tolerateReadError) => {
    while (received < expectedLen) {
      let chunk;
      try {
        chunk = await r.read();
      } catch (err) {
        if (tolerateReadError) return;
        throw err;
      }
      if (chunk.done) return;
      await write(chunk.value);
    }
  };
  let current = reader;
  try {
    await write(firstChunk);
    if (!firstDone) await drain(reader, true);
    if (received < expectedLen) {
      try { await reader.cancel(); } catch (_) {}
      const more = await resume(received);
      const range = more.headers.get("content-range") || "";
      if (more.status !== 206 || !range.startsWith(`bytes ${received}-`)) {
        try { await more.body?.cancel(); } catch (_) {}
        throw new Error(`resume failed at ${received}: HTTP ${more.status} ${range}`);
      }
      current = more.body.getReader();
      await drain(current, false);
    }
    if (received < expectedLen) throw new Error(`upstream body truncated: ${received}/${expectedLen}`);
    await writer.close();
  } catch (err) {
    try { await current.cancel(); } catch (_) {}
    try { await writer.abort(err); } catch (_) {}
  }
}

// Detect TS/media segments disguised with fake extensions (.jpg, .html, .png, etc.)
// TS sync byte = 0x47 (G), repeats every 188 bytes
// fMP4 starts with ftyp/moof/moov box
function detectMediaType(bytes, fallbackContentType) {
  if (bytes && bytes.length > 188 && bytes[0] === 0x47 && bytes[188] === 0x47) {
    return "video/mp2t";
  }
  if (bytes && bytes.length > 8) {
    const boxType = new TextDecoder().decode(bytes.slice(4, 8));
    if (boxType === "ftyp" || boxType === "moof" || boxType === "moov") {
      return "video/mp4";
    }
  }
  return fallbackContentType || "application/octet-stream";
}
