/* ===== TV browser flex-gap detection =====
   Smart-TV browsers ก่อน Chromium 84 ไม่รองรับ flexbox gap → ตรวจ runtime
   แล้วเติม class no-flex-gap ที่ <html> ให้ CSS ใช้ margin fallback แทน
   (modern browser ได้ class flex-gap → ใช้ gap ตามเดิม ไม่ double-space) */
(function detectFlexGap() {
  const docEl = document.documentElement;
  try {
    const probe = document.createElement("div");
    probe.style.display = "flex";
    probe.style.flexDirection = "column";
    probe.style.rowGap = "1px";
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.appendChild(document.createElement("div"));
    probe.appendChild(document.createElement("div"));
    (document.body || docEl).appendChild(probe);
    const supported = probe.scrollHeight === 1;
    probe.parentNode.removeChild(probe);
    docEl.classList.add(supported ? "flex-gap" : "no-flex-gap");
  } catch (e) {
    docEl.classList.add("no-flex-gap");
  }
})();

/* ===== Config ===== */
const pathBeforeWeb = location.pathname.split("/web/")[0] || "";
const SITE_BASE_PATH = pathBeforeWeb === "/" ? "" : pathBeforeWeb;
const RAW_GITHUB_BASE =
  "https://raw.githubusercontent.com/natajrak/IPTV-Player/refs/heads/main/";
/**
 * เปิดผ่าน server.js ในเครื่อง/วง LAN: localhost, 127.x, IP ส่วนตัว (10.x, 172.16–31.x, 192.168.x) หรือ *.local
 * → โหลด playlist จากเครื่อง และใช้ HLS proxy ของ server.js
 */
function isLocalHost(host) {
  if (host === "localhost" || /\.local$/i.test(host)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}
const IS_LOCAL_DEV = isLocalHost(location.hostname);
/**
 * เปิดผ่าน server.js ในเครื่อง → stream ที่ห่อ hls-proxy (Vercel) เปลี่ยนไปใช้ /api/hls-proxy ของ server.js แทน
 * playlist ยังเก็บ URL ของ Vercel ไว้เหมือนเดิม
 */
function toLocalHlsProxy(url) {
  if (!IS_LOCAL_DEV || !/\/api\/hls-proxy\?/i.test(String(url || ""))) return url;
  try {
    const u = new URL(url);
    return `${location.origin}${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}
const PLAYLIST_URL = IS_LOCAL_DEV
  ? `${SITE_BASE_PATH}/playlist/main.txt`
  : `${RAW_GITHUB_BASE}playlist/main.txt`;

/** รันในแอป Android (WebView โหลดด้วย ?app=1) — ใช้ซ่อน breadcrumb เฉพาะในแอป */
const IS_NATIVE_APP = new URLSearchParams(location.search).get("app") === "1";
if (IS_NATIVE_APP) document.documentElement.classList.add("bkl-app");

const PAGE_SIZE = 24;
// เรื่องยาว (Conan 1,200+ ตอน) เรนเดอร์ทีเดียวหมดทำให้เลื่อนรีโมทหลายร้อยแถว
// จึงหั่นเป็นช่วงละ 100 ตอน แล้วมีแถบให้กระโดดข้ามช่วง
const EPISODE_CHUNK_SIZE = 100;
const PAGINATION_ICON_PREV = `<i class="fi fi-br-angle-small-left" aria-hidden="true"></i>`;
const PAGINATION_ICON_NEXT = `<i class="fi fi-br-angle-small-right" aria-hidden="true"></i>`;
const PAGINATION_ICON_FIRST = `<i class="fi fi-br-angle-double-small-left" aria-hidden="true"></i>`;
const PAGINATION_ICON_LAST = `<i class="fi fi-br-angle-double-small-right" aria-hidden="true"></i>`;
const PAGINATION_FIRST_LAST_THRESHOLD = 5; // show First/Last only when more than this many pages
const SECTION_BACK_ICON = `<i class="fi fi-br-arrow-left" aria-hidden="true"></i>`;
const PLAYER_ICON_PLAY = `<i class="fi fi-sr-play" aria-hidden="true"></i>`;
const PLAYER_ICON_PAUSE = `<i class="fi fi-sr-pause" aria-hidden="true"></i>`;
const EPISODES_ICON = `<i class="fi fi-rr-list" aria-hidden="true"></i>`;
const TV_FOCUSABLE_SELECTOR = [
  "button:not([disabled]):not(.hidden)",
  "#search-input:not([disabled])",
  "#player-seek",
  ".card[tabindex='0']",
  ".ep-card[tabindex='0']",
  ".search-item[tabindex='0']",
  ".breadcrumb-item[tabindex='0']",
  ".logo[tabindex='0']",
].join(", ");
const TV_BACK_KEYS = new Set(["Escape", "Backspace", "GoBack", "BrowserBack"]);
const TV_BACK_KEYCODES = new Set([8, 27, 10009, 461]);

/* ===== Keyboard normalization for old TV browsers =====
   Smart-TV browsers เก่า (เช่น Samsung TizenBrowser ~2014-2015, engine ≈ Chrome 49-50)
   ไม่รองรับ KeyboardEvent.key (เพิ่งมีตอน Chrome 51) → eventKey(e) เป็น undefined ทำให้
   D-pad/Enter ใช้ไม่ได้ ใช้ eventKey() แปลง keyCode → ชื่อปุ่มมาตรฐานแทนเมื่อ key หาย */
const KEYCODE_TO_KEY = {
  8: "Backspace",
  13: "Enter",
  27: "Escape",
  32: " ",
  37: "ArrowLeft",
  38: "ArrowUp",
  39: "ArrowRight",
  40: "ArrowDown",
};
const ARROW_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
function eventKey(ev) {
  const k = ev.key;
  if (k && k !== "Unidentified") return k;
  return KEYCODE_TO_KEY[ev.keyCode] || k || "";
}

/* ===== State ===== */
let navHistory = [];
let currentStations = [];
/** trackMode ของสื่อที่กำลังเล่น — event ของ hls อ่านค่านี้ จึงสลับ track ได้โดยไม่สร้าง hls ใหม่ */
let activeTrackMode = null;
/** ตัวระบุไฟล์ที่กำลังเล่น (ดู mediaKeyOf) — "" = ไม่มี */
let currentMediaKey = "";
/** stations ที่ station ปัจจุบันเล่นอยู่ — ใช้ตัดสินว่าเป็นการสลับ track ในภาคเดียวกันหรือไม่ */
let playingStationList = null;
let currentIndex = 0;
let hls = null;
let upnextCountdown = null;
let upnextCancelled = false;
let shuffleMode = false;
const SHUFFLE_TRAIL_MAX = 20;
let shuffleTrail = [];
let shuffleTrailPos = -1;
let shufflePlayed = new Set();
let playerBaseStations = [];
let playEpisodeEpoch = 0;
// จริงหรือไม่ว่ารอบเล่นล่าสุดตกไป native เพราะไม่มี HLS runtime —
// ใช้กันไม่ให้ MediaError 4 ("รูปแบบไม่รองรับ") เขียนทับข้อความที่บอกสาเหตุจริง
let hlsRuntimeMissing = false; // bumps per playEpisode call — async resolvers check to abort stale work

/* ===== Stream resolvers =====
 * Map ชื่อ resolver → worker endpoint. ใช้สำหรับเว็บที่ stream URL หมดอายุเร็ว
 * (HMAC signature + expiration) — playlist เก็บ ep page URL + `resolver` flag,
 * player เรียก worker resolve ตอนเล่นเพื่อได้ fresh signed URL.
 */
const STREAM_RESOLVERS = {
  anifume: "https://shy-haze-2452.natajrak-p.workers.dev/resolve/anifume",
  kurokamii: "https://shy-haze-2452.natajrak-p.workers.dev/resolve/kurokamii",
  "anime-hdzero":
    "https://shy-haze-2452.natajrak-p.workers.dev/resolve/anime-hdzero",
  zmdb: "https://shy-haze-2452.natajrak-p.workers.dev/resolve/zmdb",
  getplayer: "https://shy-haze-2452.natajrak-p.workers.dev/resolve/getplayer",
};

/** Resolve station ที่มี `resolver` flag → fresh stream URL */
async function resolveStreamUrl(station) {
  const endpoint = STREAM_RESOLVERS[station.resolver];
  if (!endpoint) throw new Error(`unknown resolver: ${station.resolver}`);
  const url = `${endpoint}?url=${encodeURIComponent(station.url)}`;
  const resp = await fetch(url, { method: "GET" });
  if (!resp.ok) throw new Error(`resolver HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data || !data.stream)
    throw new Error(data?.error || "no stream in resolver response");
  return data.stream;
}
let isAvMode = false;
let searchIndex = [];
let searchIndexPromise = null;
let searchIndexRootNode = null;
const searchIndexVisitedUrls = new Set();
const searchIndexEntryKeys = new Set();
let currentPage = 0;
let currentSortOrder = "za"; // default: descending (newest first for series/movies)
let currentSortMode = "updated"; // 'alpha' | 'release' | 'updated' — series/movie tabs only
let privateUnlocked = false; // unlocks all private categories at once

// Salted SHA-256 of the unlock code — hides the literal code from anyone reading the source.
// To rotate the code: `node -e "const c=require('crypto'); console.log(c.createHash('sha256').update('<new-code>' + '<salt-below>').digest('hex'));"`
// Then paste the result into PRIVATE_UNLOCK_HASH below.
const PRIVATE_UNLOCK_SALT = "bkl-play-2026-private-v1";
const PRIVATE_UNLOCK_HASH =
  "185f94f034c271ba3a165be96f9c54fde01ddfef46f9de140e33102d0ce8fbfe";
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** หมุนบิตขวา n ตำแหน่ง (32-bit) */
function rotr32(x, n) {
  return (x >>> n) | (x << (32 - n));
}

/**
 * SHA-256 แบบ pure JS สำหรับตอนไม่มี crypto.subtle
 * (เปิดผ่าน http ที่ไม่ใช่ localhost เช่น IP ในวง LAN หรือ TV browser เก่า — ไม่ใช่ secure context)
 * @param {Uint8Array} bytes
 * @returns {string} hex 64 ตัว
 */
function sha256HexFallback(bytes) {
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLen = bytes.length * 8;
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(padded.length - 4, bitLen >>> 0);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = rotr32(x, 7) ^ rotr32(x, 18) ^ (x >>> 3);
      const s1 = rotr32(y, 17) ^ rotr32(y, 19) ^ (y >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let k = h[7];
    for (let i = 0; i < 64; i++) {
      const t1 =
        (k +
          (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) +
          ((e & f) ^ (~e & g)) +
          SHA256_K[i] +
          w[i]) >>>
        0;
      const t2 =
        ((rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) +
          ((a & b) ^ (a & c) ^ (b & c))) >>>
        0;
      k = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += k;
  }
  return Array.from(h)
    .map((v) => ("0000000" + v.toString(16)).slice(-8))
    .join("");
}

async function sha256Hex(text) {
  const buf = new TextEncoder().encode(text);
  if (!(window.crypto && window.crypto.subtle)) return sha256HexFallback(buf);
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

let currentGroups = [];
let currentGroupTitle = "";
let currentGroupParent = null;
let inheritedRefererCache = null;
let crossSeasonQueue = [];
let crossSeasonIndex = -1;
let crossSeasonSeasons = [];
let epPanelSeasonFilter = "";
let currentSeasonTitle = "";
let playerSectionTitle = ""; // sectionTitle from renderStations (movie part name for movies)
let moviePartMode = false; // player opened on a multi-part movie franchise → ภาค tabs + same-track cross-part queue
let moviePartQueueTrack = ""; // track name the cross-part queue is currently built for (พากย์ไทย/ซับไทย)
let moviePartLoadToken = 0; // guards async sibling-part prefetch against stale completion
let moviePartCache = {}; // url → stations[] (fetched sibling part files)
let playerNoticeTimer = null;
let searchDownLastAt = 0;
let activeSearchIdx = -1;
let preSearchState = null; // saved state before search
let searchReturnState = null;
let lastNode = null;
let lastTitle = "Home";
let lastFetchUrl = null;
let focusRefreshTimer = null;

/* ===== DOM refs ===== */
const loading = document.getElementById("loading");
const errorView = document.getElementById("error-view");
const errorMsg = document.getElementById("error-message");
const gridView = document.getElementById("grid-view");
const breadcrumb = document.getElementById("breadcrumb");
const logo = document.querySelector(".logo");

const playerOverlay = document.getElementById("player-overlay");
const playerVideo = document.getElementById("player-video");
const playerLoading = document.getElementById("player-loading");
const playerBack = document.getElementById("player-back");
const playerTitle = document.getElementById("player-title");
const playerNotice = document.getElementById("player-notice");
const playerSeek = document.getElementById("player-seek");
const playerTime = document.getElementById("player-time");
const seekPreview = document.getElementById("seek-preview");
const seekPreviewThumb = document.getElementById("seek-preview-thumb");
const seekPreviewTime = document.getElementById("seek-preview-time");

const btnPrevEp = document.getElementById("btn-prev-ep");
const btnRewind = document.getElementById("btn-rewind");
const btnPlayPause = document.getElementById("btn-playpause");
const btnForward = document.getElementById("btn-forward");
const btnNextEp = document.getElementById("btn-next-ep");
const btnMute = document.getElementById("btn-mute");
const volumeSlider = document.getElementById("volume-slider");
/**
 * iOS/iPadOS ตั้ง video.volume จากเว็บไม่ได้ → ซ่อนแถบเสียง เหลือปุ่ม mute
 * ตรวจจากตัวเครื่องด้วย เพราะ iOS รุ่นใหม่อ่านค่า volume ที่ตั้งกลับได้ ทำให้ probe อย่างเดียวจับไม่ได้
 * (iPadOS บอกตัวเป็น Mac → แยกด้วย maxTouchPoints)
 */
const IS_IOS_DEVICE =
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
if (
  IS_IOS_DEVICE ||
  (() => {
    const probe = document.createElement("video");
    probe.volume = 0.5;
    return probe.volume !== 0.5;
  })()
)
  volumeSlider.style.display = "none";
const btnPip = document.getElementById("btn-pip");
const btnAirPlay = document.getElementById("btn-airplay");
const btnFullscreen = document.getElementById("btn-fullscreen");
const btnEpisodes = document.getElementById("btn-episodes");
const btnShuffle = document.getElementById("btn-shuffle");
const btnAutoSkip = document.getElementById("btn-auto-skip");
const qualityWrap = document.querySelector(".quality-wrap");
const btnQuality = document.getElementById("btn-quality");
const qualityLabel = document.getElementById("quality-label");
const qualityMenu = document.getElementById("quality-menu");
const qualityMenuList = document.getElementById("quality-menu-list");
const btnPrevCheckpoint = document.getElementById("btn-prev-checkpoint");
const btnNextCheckpoint = document.getElementById("btn-next-checkpoint");
const skipSegmentBtn = document.getElementById("skip-segment-btn");
const skipNotice = document.getElementById("skip-notice");
const epPanel = document.getElementById("ep-panel");
const epPanelTitle = document.getElementById("ep-panel-title");
const epPanelTabs = document.getElementById("ep-panel-tabs");
const epPanelGrid = document.getElementById("ep-panel-grid");
const epPanelClose = document.getElementById("ep-panel-close");

const upnextToast = document.getElementById("upnext-toast");
const upnextThumb = document.getElementById("upnext-thumb");
const upnextTitle = document.getElementById("upnext-title");
const upnextCountEl = document.getElementById("upnext-countdown");
const upnextBar = document.getElementById("upnext-bar");
const upnextPlayBtn = document.getElementById("upnext-play-now");
const upnextCancelBtn = document.getElementById("upnext-cancel");

const searchInput = document.getElementById("search-input");
const searchClear = document.getElementById("search-clear");
const searchResults = document.getElementById("search-results");
const appSplash = document.getElementById("app-splash");
const ptrIndicator = document.getElementById("ptr");
const ptrRing = ptrIndicator.querySelector(".ptr-ring");
const ptrArc = ptrIndicator.querySelector(".ptr-arc");
const appMain = document.getElementById("app-main");

let avActiveGenre = null;
let avActiveActress = null;

/* ===== Init ===== */
logo.addEventListener("click", () => {
  navHistory = [];
  preSearchState = null;
  searchInput.value = "";
  searchClear.classList.add("hidden");
  closeSearch();
  fetchAndRender(PLAYLIST_URL, "Home");
});
logo.tabIndex = 0;
logo.setAttribute("role", "button");
logo.setAttribute("aria-label", "กลับหน้าแรก");
logo.addEventListener("keydown", (e) => {
  if (eventKey(e) === "Enter" || eventKey(e) === " ") {
    e.preventDefault();
    logo.click();
  }
});

/** Native Android shell BACK bridge — MainActivity calls this on hardware BACK.
    Returns true when the web app consumed it (closed player/search/stepped up),
    false when at root so the shell exits the app. */
window.__nativeBack = handleTVBack;

window.addEventListener("keydown", (e) => {
  if (isTypingTarget(e.target)) return;

  if (!playerOverlay.classList.contains("hidden")) {
    if (handlePlayerKeyboardShortcuts(e)) {
      e.preventDefault();
      return;
    }
  }

  if (isTVBackKey(e) && handleTVBack()) {
    e.preventDefault();
    return;
  }

  const navKey = eventKey(e);
  if (ARROW_KEYS.has(navKey)) {
    e.preventDefault();
    moveTVFocus(navKey);
    return;
  }

  if (eventKey(e) === "Enter") {
    const el = document.activeElement;
    if (isTVFocusable(el)) {
      e.preventDefault();
      el.click();
      return;
    }
  }

  if (
    eventKey(e) === " " &&
    !playerOverlay.classList.contains("hidden") &&
    document.activeElement === playerVideo
  ) {
    e.preventDefault();
    togglePlayPause();
  }
});

document.addEventListener("click", (e) => {
  if (!document.getElementById("search-container").contains(e.target))
    closeSearch();
});

fetchAndRender(PLAYLIST_URL, "Home");

/* ===== Fetch & Render ===== */
async function fetchAndRender(
  url,
  title,
  pushHistory = false,
  previousNode = null,
  { page = null, sort = null } = {},
) {
  showLoading();
  try {
    const { data, sourceUrl } = await fetchJSON(url);
    const node = normalizePlaylistNode(data, sourceUrl);
    if (pushHistory && previousNode) {
      navHistory.push({
        node: previousNode,
        title,
        page: currentPage,
        sort: currentSortOrder,
        url: null,
      });
    }
    if (!searchIndexRootNode && title === "Home") {
      searchIndexRootNode = node;
      // Defer 2 วิให้ user เห็น Home ก่อน แล้วค่อยโหลด index.txt ของแต่ละหมวดมาทำ search index
      setTimeout(() => {
        searchIndexPromise = buildSearchIndexRecursive(node, [
          { node, title: "Home" },
        ]).catch(() => {});
      }, 2000);
    }
    lastFetchUrl = url;
    renderNode(node, title, { page, sort });
  } catch (err) {
    showError(err.message || "โหลดข้อมูลไม่สำเร็จ");
  }
}

async function fetchJSON(url) {
  // Add cache-busting for local dev to always get fresh data
  const fetchUrl = IS_LOCAL_DEV
    ? url + (url.includes("?") ? "&" : "?") + "_t=" + Date.now()
    : url;
  // 429 retry: GitHub Raw rate-limit → wait + retry once
  let res = await fetch(fetchUrl);
  if (res.status === 429) {
    await new Promise((r) => setTimeout(r, 30000));
    res = await fetch(fetchUrl);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return { data, sourceUrl: res.url || url };
}

function normalizeUrlByBase(url, sourceUrl = null) {
  if (typeof url !== "string") return url;

  const normalizedUrl = url.trim();
  if (!normalizedUrl) return normalizedUrl;

  if (IS_LOCAL_DEV && normalizedUrl.startsWith(RAW_GITHUB_BASE)) {
    const repoPath = normalizedUrl
      .slice(RAW_GITHUB_BASE.length)
      .replace(/^\/+/, "");
    return `${SITE_BASE_PATH}/${repoPath}`;
  }

  if (/^(?:https?:|data:|blob:|javascript:)/i.test(normalizedUrl)) {
    return normalizedUrl;
  }

  if (normalizedUrl.startsWith("/")) {
    return `${SITE_BASE_PATH}${normalizedUrl}`;
  }

  try {
    const base = sourceUrl || window.location.href;
    return new URL(normalizedUrl, base).toString();
  } catch (_) {
    return normalizedUrl;
  }
}

function normalizePlaylistNode(node, sourceUrl = null) {
  if (!node || typeof node !== "object") return node;

  const cloned = Array.isArray(node) ? [...node] : { ...node };

  if (!Array.isArray(cloned)) {
    if (typeof cloned.image === "string")
      cloned.image = normalizeUrlByBase(cloned.image, sourceUrl);
    if (typeof cloned.url === "string")
      cloned.url = normalizeUrlByBase(cloned.url, sourceUrl);
  }

  Object.keys(cloned).forEach((key) => {
    const value = cloned[key];
    if (!value) return;
    if (Array.isArray(value))
      cloned[key] = value.map((item) => normalizePlaylistNode(item, sourceUrl));
    else if (typeof value === "object")
      cloned[key] = normalizePlaylistNode(value, sourceUrl);
  });

  return cloned;
}

/* ===== Search Index ===== */
function pushSearchIndexEntry(group, historyChain) {
  const name = group.name || group.info || "";
  if (!name) return;
  const key = `${name}::${group.url || ""}::${historyChain.map((h) => h.title).join(">")}`;
  if (searchIndexEntryKeys.has(key)) return;
  searchIndexEntryKeys.add(key);
  searchIndex.push({
    name,
    image: group.image || null,
    node: group,
    path: historyChain.map((h) => h.title),
    historyChain: [...historyChain],
  });
}

/** search index โหลดเฉพาะ index.txt ของหมวด (ชื่อเรื่อง) ไม่โหลดไฟล์รายเรื่อง (~330 ไฟล์ ทำให้ค้นหารอนาน) */
const SEARCH_INDEX_URL_RE = /\/index\.txt(?:[?#]|$)/;

async function buildSearchIndexRecursive(node, historyChain, sourceUrl = null) {
  const groups = node?.groups || [];
  for (const group of groups) {
    // Skip private categories until unlocked
    if (!privateUnlocked && group.private) continue;

    pushSearchIndexEntry(group, historyChain);
    const nextTitle = group.name || group.info || "...";
    const nextHistory = [...historyChain, { node: group, title: nextTitle }];

    if (group.groups?.length) {
      await buildSearchIndexRecursive(group, nextHistory, sourceUrl);
      continue;
    }

    if (group.url && !group.stations) {
      const resolvedUrl = normalizeUrlByBase(group.url, sourceUrl);
      if (!resolvedUrl || !SEARCH_INDEX_URL_RE.test(resolvedUrl)) continue;
      if (searchIndexVisitedUrls.has(resolvedUrl)) continue;
      searchIndexVisitedUrls.add(resolvedUrl);
      try {
        const { data, sourceUrl: childSourceUrl } =
          await fetchJSON(resolvedUrl);
        const childNode = normalizePlaylistNode(data, childSourceUrl);
        // For search navigation, keep a renderable parent-node chain.
        // If this group is URL-based, store its loaded node in history instead of the lightweight link object.
        const loadedHistory = [
          ...historyChain,
          { node: childNode, title: nextTitle },
        ];
        await buildSearchIndexRecursive(
          childNode,
          loadedHistory,
          childSourceUrl,
        );
      } catch (_) {
        // Skip broken child playlist URLs in search index.
      }
    }
  }
}

/* ===== Search UI ===== */
searchInput.addEventListener("input", async () => {
  const q = searchInput.value.trim();
  activeSearchIdx = -1;

  // Secret code (hashed) to unlock private categories.
  // Only run the hash check for plausible inputs (skip empty / too-short / too-long).
  if (!privateUnlocked && q.length >= 4 && q.length <= 32) {
    let candidate = "";
    try {
      candidate = await sha256Hex(q + PRIVATE_UNLOCK_SALT);
    } catch (err) {
      console.warn("[unlock] hash failed:", err);
    }
    if (candidate === PRIVATE_UNLOCK_HASH) {
      privateUnlocked = true;
      searchInput.value = "";
      searchClear.classList.add("hidden");
      closeSearch();
      // Re-render current view to show private categories
      if (lastNode) renderNode(lastNode, lastTitle);
      // Build search index for newly unlocked private categories
      if (searchIndexRootNode) {
        buildSearchIndexRecursive(searchIndexRootNode, [
          { node: searchIndexRootNode, title: "Home" },
        ]).catch(() => {});
      }
      return;
    }
  }

  // save state before first search action
  if (q && !preSearchState) {
    preSearchState = {
      node: lastNode,
      title: lastTitle,
      history: [...navHistory],
      page: currentPage,
      sort: currentSortOrder,
      query: q,
    };
  }

  // toggle clear button
  searchClear.classList.toggle("hidden", q.length === 0);

  if (!q) {
    closeSearch();
    // If on AV browsable page, reapply filters (without text search)
    if (lastNode?.browsable && browseAllStations.length) {
      applyAvFilters();
    }
    return;
  }

  // AV browsable page: use combined filter (search + genre + actress)
  if (lastNode?.browsable && browseAllStations.length) {
    closeSearch();
    applyAvFilters();
    return;
  }

  // Normal search for non-AV pages
  if (searchIndexPromise) {
    await searchIndexPromise;
  } else if (searchIndexRootNode) {
    searchIndexPromise = buildSearchIndexRecursive(searchIndexRootNode, [
      { node: searchIndexRootNode, title: "Home" },
    ]).catch(() => {});
    await searchIndexPromise;
  }

  const results = searchIndex
    .filter((e) => e.name.toLowerCase().includes(q.toLowerCase()))
    .slice(0, 8);
  renderSearchResults(results, q);
});

searchInput.addEventListener("keydown", (e) => {
  const key = eventKey(e);
  if (key !== "ArrowDown" && key !== "Enter") return;
  const items = searchResults.querySelectorAll(".search-item");
  if (!items.length) return;
  // เข้าไปเลือกผลลัพธ์: ปิด soft keyboard (blur) แล้วโฟกัส "จริง" ที่ผลลัพธ์แรก
  // บนทีวี ตอน IME เปิด ปุ่ม OK จะถูกคีย์บอร์ดกิน เลือกผลลัพธ์ไม่ได้ — พอ blur แล้ว D-pad + OK ทำงานปกติ
  e.preventDefault();
  activeSearchIdx = -1;
  searchInput.blur();
  focusTVElement(items[0]);
});

searchClear.addEventListener("click", () => {
  searchInput.value = "";
  searchClear.classList.add("hidden");
  closeSearch();
  // AV browsable: reapply filters (without text search)
  if (lastNode?.browsable && browseAllStations.length) {
    applyAvFilters();
    return;
  }
  if (preSearchState) {
    navHistory = preSearchState.history;
    renderNode(preSearchState.node, preSearchState.title, {
      page: preSearchState.page,
      sort: preSearchState.sort,
    });
    preSearchState = null;
  }
});

/* ===== AV Filter (inline in section header) ===== */
function closeAvDropdowns() {
  document.getElementById("av-filter-genre-dropdown")?.classList.add("hidden");
  document
    .getElementById("av-filter-actress-dropdown")
    ?.classList.add("hidden");
}
function resetAvFilters() {
  avActiveGenre = null;
  avActiveActress = null;
}

function buildAvDropdown(dropdownEl, items, onSelect) {
  dropdownEl.innerHTML =
    `<input type="search" placeholder="ค้นหา..." autocomplete="off" />` +
    items
      .map(
        (it) =>
          `<div class="av-filter-option" data-value="${esc(it.name)}">${esc(it.name)}<span class="av-filter-count">${it.count}</span></div>`,
      )
      .join("");

  const searchBox = dropdownEl.querySelector("input");
  const options = dropdownEl.querySelectorAll(".av-filter-option");

  searchBox.addEventListener("input", () => {
    const q = searchBox.value.trim().toLowerCase();
    options.forEach((opt) => {
      opt.style.display = opt.dataset.value.toLowerCase().includes(q)
        ? ""
        : "none";
    });
  });
  searchBox.addEventListener("keydown", (e) => e.stopPropagation());

  options.forEach((opt) => {
    opt.addEventListener("click", () => {
      onSelect(opt.dataset.value);
      closeAvDropdowns();
    });
  });
}

function applyAvFilters() {
  if (!browseAllStations.length) return;
  const q = searchInput.value.trim().toLowerCase();
  let filtered = browseAllStations;

  if (q) {
    filtered = filtered.filter((s) => {
      if ((s.name || "").toLowerCase().includes(q)) return true;
      const actresses = s.meta?.actresses;
      if (
        actresses &&
        (Array.isArray(actresses) ? actresses : [actresses]).some((a) =>
          a.toLowerCase().includes(q),
        )
      )
        return true;
      const genres = s.meta?.genres;
      if (
        genres &&
        (Array.isArray(genres) ? genres : [genres]).some((g) =>
          g.toLowerCase().includes(q),
        )
      )
        return true;
      return false;
    });
  }
  if (avActiveGenre) {
    filtered = filtered.filter((s) => {
      const genres = s.meta?.genres;
      return (
        genres &&
        (Array.isArray(genres) ? genres : [genres]).some(
          (g) => g === avActiveGenre,
        )
      );
    });
  }
  if (avActiveActress) {
    filtered = filtered.filter((s) => {
      const actresses = s.meta?.actresses;
      return (
        actresses &&
        (Array.isArray(actresses) ? actresses : [actresses]).some(
          (a) => a === avActiveActress,
        )
      );
    });
  }

  currentPage = 0;
  renderBrowsableStations(filtered, browseTitle, browseParentNode, {
    isFilter: true,
  });
}

function collectAvMeta(field) {
  const countMap = {};
  browseAllStations.forEach((s) => {
    const values = s.meta?.[field];
    if (!values) return;
    (Array.isArray(values) ? values : [values]).forEach((v) => {
      countMap[v] = (countMap[v] || 0) + 1;
    });
  });
  return Object.entries(countMap)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);
}

function wireAvFilterButtons() {
  const genreBtn = document.getElementById("av-filter-genre-btn");
  const genreDd = document.getElementById("av-filter-genre-dropdown");
  const actressBtn = document.getElementById("av-filter-actress-btn");
  const actressDd = document.getElementById("av-filter-actress-dropdown");
  const clearBtn = document.getElementById("av-filter-clear");
  if (!genreBtn) return;

  genreBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (avActiveGenre) {
      avActiveGenre = null;
      applyAvFilters();
      return;
    }
    const wasOpen = !genreDd.classList.contains("hidden");
    closeAvDropdowns();
    if (wasOpen) return;
    buildAvDropdown(genreDd, collectAvMeta("genres"), (val) => {
      avActiveGenre = val;
      applyAvFilters();
    });
    genreDd.classList.remove("hidden");
    genreDd.querySelector("input")?.focus();
  });

  actressBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (avActiveActress) {
      avActiveActress = null;
      applyAvFilters();
      return;
    }
    const wasOpen = !actressDd.classList.contains("hidden");
    closeAvDropdowns();
    if (wasOpen) return;
    buildAvDropdown(actressDd, collectAvMeta("actresses"), (val) => {
      avActiveActress = val;
      applyAvFilters();
    });
    actressDd.classList.remove("hidden");
    actressDd.querySelector("input")?.focus();
  });

  clearBtn?.addEventListener("click", () => {
    avActiveGenre = null;
    avActiveActress = null;
    applyAvFilters();
  });
}

// Close dropdowns when clicking outside
document.addEventListener("click", (e) => {
  if (!e.target.closest(".av-filter-group")) closeAvDropdowns();
});

function updateActiveSearch(items) {
  items.forEach((el, i) =>
    el.classList.toggle("active", i === activeSearchIdx),
  );
}

function renderSearchResults(results, q) {
  if (results.length === 0) {
    searchResults.innerHTML = `<div class="search-no-result">ไม่พบ "${esc(q)}"</div>`;
  } else {
    searchResults.innerHTML = results
      .map((r, i) => {
        const thumb = r.image
          ? `<img class="search-thumb" src="${esc(r.image)}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
          : "";
        const ph = `<div class="search-thumb-ph" style="${r.image ? "display:none" : ""}">🎬</div>`;
        const pathStr = r.path.length ? esc(r.path.join(" › ")) : "";
        const title = splitCardTitle(r.name);
        return `<div class="search-item" data-idx="${i}" tabindex="0" role="button">${thumb}${ph}
        <div class="search-item-info">
          <div class="search-item-name">
            <div class="search-item-name-main">${esc(title.main)}</div>
            ${title.th ? `<div class="search-item-name-th">${esc(title.th)}</div>` : ""}
          </div>
          ${pathStr ? `<div class="search-item-path">${pathStr}</div>` : ""}
        </div></div>`;
      })
      .join("");

    searchResults.querySelectorAll(".search-item").forEach((el, i) => {
      el.addEventListener("click", () => {
        navigateToSearchResult(results[i]);
      });
      el.addEventListener("keydown", (e) => {
        if (eventKey(e) === "Enter" || eventKey(e) === " ") {
          e.preventDefault();
          e.stopPropagation();
          el.click();
        }
      });
    });
  }
  searchResults.classList.remove("hidden");
}

function navigateToSearchResult(entry) {
  if (preSearchState) {
    searchReturnState = {
      node: preSearchState.node,
      title: preSearchState.title,
      history: [...preSearchState.history],
      page: preSearchState.page,
      sort: preSearchState.sort,
      query: preSearchState.query || searchInput.value.trim(),
    };
  }

  // Set navHistory to reconstruct proper breadcrumb
  navHistory = [...entry.historyChain];
  closeSearch();
  // Keep search text visible
  searchClear.classList.remove("hidden");

  const group = entry.node;
  if (group.url && !group.groups && !group.stations) {
    fetchAndRender(group.url, group.name || "...");
  } else {
    renderNode(group, group.name || "...");
  }
}

function clearSearchReturnState() {
  searchReturnState = null;
  preSearchState = null;
}

function closeSearch() {
  searchResults.classList.add("hidden");
  activeSearchIdx = -1;
}

function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  if (tag === "INPUT") {
    // slider (เช่น seekbar) ไม่ใช่ช่องพิมพ์ — ปล่อยให้ตัวจัดการ D-pad ทำงานได้
    return (target.type || "text").toLowerCase() !== "range";
  }
  return tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function isTVBackKey(e) {
  return TV_BACK_KEYS.has(eventKey(e)) || TV_BACK_KEYCODES.has(e.keyCode);
}

function handleTVBack() {
  if (!playerOverlay.classList.contains("hidden")) {
    if (!qualityMenu.classList.contains("hidden")) {
      closeQualityMenu({ restoreFocus: true });
      showPlayerUI();
      return true;
    }
    if (!epPanel.classList.contains("hidden")) {
      epPanel.classList.add("hidden");
      btnEpisodes.focus({ preventScroll: true });
      showPlayerUI(); // ปิดแผงแล้วเริ่มจับเวลา auto-hide บาร์ใหม่
      return true;
    }
    closePlayer();
    return true;
  }

  if (!searchResults.classList.contains("hidden")) {
    closeSearch();
    queueFocusRefresh();
    return true;
  }

  if (navHistory.length > 0) {
    goBackOneStep();
    return true;
  }

  return false;
}

function isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.classList?.contains("hidden")) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  if (style.opacity === "0") {
    // ปุ่มใน player bar/header ตอนสั่งโชว์ UI (.show-ui) อาจกำลัง fade-in (opacity 0→1)
    // อย่าตัดออกเพราะ opacity ชั่วขณะ ไม่งั้น D-pad จะโฟกัสปุ่ม (เช่นเลือก EP) ไม่ได้ตอนวิดีโอเล่น
    const inShowingPlayerUI =
      el.closest?.("#player-overlay.show-ui") &&
      el.closest?.("#player-bar, #player-header");
    if (!inShowingPlayerUI) return false;
  }
  if (el.offsetParent === null && style.position !== "fixed") return false;
  return true;
}

function isTVFocusable(el) {
  return !!(
    el &&
    el.matches &&
    el.matches(TV_FOCUSABLE_SELECTOR) &&
    isElementVisible(el)
  );
}

function getTVFocusableElements() {
  const root = playerOverlay.classList.contains("hidden")
    ? document
    : playerOverlay;
  return Array.from(root.querySelectorAll(TV_FOCUSABLE_SELECTOR)).filter(
    isTVFocusable,
  );
}

function focusTVElement(el) {
  if (!el) return;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "nearest", inline: "nearest" });
  // #app-header เป็น position:fixed ทับด้านบน — scrollIntoView({block:"nearest"})
  // มองว่าการ์ดแถวบน "เห็นแล้ว" ทั้งที่ถูก header บัง เลยเลื่อนขึ้นไม่สุด
  // ชดเชยด้วยการเลื่อนเพิ่มให้พ้น header (เฉพาะหน้า grid ไม่ใช่ใน player overlay/header เอง)
  if (
    playerOverlay.classList.contains("hidden") &&
    el.closest &&
    !el.closest("#app-header")
  ) {
    const header = document.getElementById("app-header");
    const gap = (header ? header.offsetHeight : 0) + 16 - el.getBoundingClientRect().top;
    if (gap > 0) window.scrollBy(0, -gap);
  }
}

function getFocusZone(el) {
  if (!el) return "other";
  if (el.classList?.contains("card")) return "card";
  // แผงเลือกตอน (เปิดทับ player) — จัดเป็น zone เดียว จะได้ล็อกการเลื่อนไว้ในแผง
  if (el.closest?.("#ep-panel")) return "eppanel";
  if (el.closest?.("#quality-menu")) return "qualitymenu";
  if (el.closest?.("#search-results")) return "search";
  // section-header ต้องมาก่อน #pagination: ในแอป pagination ย้ายเข้าไปอยู่ใน section-header
  // → ปุ่มหน้าเลยเป็น zone "section" เดียวกับ back/sort เลื่อนซ้าย/ขวาข้ามกันได้ในแถวเดียว
  if (el.closest?.(".section-header")) return "section";
  if (el.closest?.(".range-bar")) return "range";
  if (el.closest?.(".pagination")) return "pagination";
  if (el.closest?.("#app-header")) return "header";
  return "other";
}

function hasDirectionalCandidate(current, candidates, directionKey) {
  const currentRect = current.getBoundingClientRect();
  const currentCenter = {
    x: currentRect.left + currentRect.width / 2,
    y: currentRect.top + currentRect.height / 2,
  };

  return candidates.some((el) => {
    if (el === current) return false;
    const rect = el.getBoundingClientRect();
    const center = {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
    const dx = center.x - currentCenter.x;
    const dy = center.y - currentCenter.y;
    if (directionKey === "ArrowRight") return dx > 2;
    if (directionKey === "ArrowLeft") return dx < -2;
    if (directionKey === "ArrowDown") return dy > 2;
    if (directionKey === "ArrowUp") return dy < -2;
    return false;
  });
}

function getDirectionalCandidates(current, directionKey, elements) {
  const zone = getFocusZone(current);

  // อยู่ในผลการค้นหา: ล็อกการเลื่อนให้อยู่แต่ในรายการผลลัพธ์เท่านั้น
  // ไม่งั้นกดลงจะไปโดนการ์ดที่อยู่หลัง dropdown แทนผลลัพธ์ถัดไป
  if (zone === "search") {
    return elements.filter((el) => getFocusZone(el) === "search");
  }

  if (zone === "qualitymenu") {
    return elements.filter((el) => getFocusZone(el) === "qualitymenu");
  }

  // อยู่ในแผงเลือกตอน: ล็อกการเลื่อนไว้ในแผง ไม่งั้นกดลง/ขึ้นถึงขอบจะหลุดไปโดน seekbar/ปุ่ม player ข้างหลัง
  if (zone === "eppanel") {
    const epElems = elements.filter((el) => getFocusZone(el) === "eppanel");
    const onCard = current.closest?.("#ep-panel-grid");
    if (onCard && (directionKey === "ArrowUp" || directionKey === "ArrowDown")) {
      const epCards = epElems.filter((el) => el.closest?.("#ep-panel-grid"));
      // ขึ้น/ลงในลิสต์ตอน = เลื่อนเฉพาะการ์ดตอน (แท็บ season sticky อยู่บนสุด อย่าให้ดักไว้)
      // ยกเว้นอยู่ตอนแรกสุดแล้วกดขึ้น → ค่อยออกไปแท็บ/หัวแผง
      if (
        directionKey === "ArrowUp" &&
        !hasDirectionalCandidate(current, epCards, "ArrowUp")
      ) {
        return epElems.filter((el) => !el.closest?.("#ep-panel-grid"));
      }
      return epCards;
    }
    return epElems;
  }

  const cards = elements.filter((el) => getFocusZone(el) === "card");
  const paginations = elements.filter(
    (el) => getFocusZone(el) === "pagination",
  );
  const ranges = elements.filter((el) => getFocusZone(el) === "range");
  const sections = elements.filter((el) => getFocusZone(el) === "section");
  const headers = elements.filter((el) => getFocusZone(el) === "header");

  if (zone === "card") {
    if (
      directionKey === "ArrowLeft" ||
      directionKey === "ArrowRight" ||
      directionKey === "ArrowDown"
    ) {
      if (
        directionKey === "ArrowDown" &&
        !hasDirectionalCandidate(current, cards, directionKey)
      ) {
        // แถวการ์ดล่างสุดกดลง → แถบช่วงตอน/pagination ที่อยู่ใต้กริด
        return [...paginations, ...ranges, ...cards];
      }
      return cards;
    }
    if (directionKey === "ArrowUp") {
      if (hasDirectionalCandidate(current, cards, directionKey)) return cards;
      // แถวการ์ดบนสุดกดขึ้น → ไปแถบช่วงตอนก่อน (อยู่เหนือกริดพอดี) แล้วค่อยหัวข้อ/เฮดเดอร์
      return [...ranges, ...sections, ...headers, ...cards];
    }
  }

  // แถบช่วงตอนมี 2 ชุด (บน/ล่างกริด) → ต้องมี cards อยู่ในชุดผู้สมัครทั้งขึ้นและลง
  // ตัวที่ถูกเลือกคิดจากระยะทางจริง: แถบบนกดขึ้นได้หัวข้อ, แถบล่างกดขึ้นได้การ์ดแถวสุดท้าย
  if (zone === "range") {
    if (directionKey === "ArrowLeft" || directionKey === "ArrowRight")
      return ranges;
    if (directionKey === "ArrowDown") return [...cards, ...ranges];
    if (directionKey === "ArrowUp")
      return [...cards, ...sections, ...headers, ...ranges];
  }

  if (zone === "pagination") {
    if (directionKey === "ArrowLeft" || directionKey === "ArrowRight")
      return paginations;
    if (directionKey === "ArrowDown") return paginations;
    if (directionKey === "ArrowUp") {
      if (hasDirectionalCandidate(current, cards, directionKey)) return cards;
      return [...cards, ...sections, ...headers];
    }
  }

  if (zone === "section") {
    if (directionKey === "ArrowLeft" || directionKey === "ArrowRight")
      return sections;
    if (directionKey === "ArrowDown")
      return [...ranges, ...cards, ...paginations, ...sections];
    if (directionKey === "ArrowUp") return [...headers, ...sections];
  }

  if (zone === "header") {
    if (directionKey === "ArrowLeft" || directionKey === "ArrowRight")
      return headers;
    if (directionKey === "ArrowDown")
      return [...sections, ...ranges, ...cards, ...paginations];
    if (directionKey === "ArrowUp") return headers;
  }

  return elements;
}

function moveTVFocus(directionKey) {
  const elements = getTVFocusableElements();
  if (!elements.length) return;

  const current = isTVFocusable(document.activeElement)
    ? document.activeElement
    : null;
  if (!current) {
    focusTVElement(elements[0]);
    return;
  }

  const directionalCandidates = getDirectionalCandidates(
    current,
    directionKey,
    elements,
  );
  const scanElements = directionalCandidates.length
    ? directionalCandidates
    : elements;

  const currentRect = current.getBoundingClientRect();
  const currentCenter = {
    x: currentRect.left + currentRect.width / 2,
    y: currentRect.top + currentRect.height / 2,
  };

  let best = null;
  let bestScore = Number.POSITIVE_INFINITY;

  const horizontal =
    directionKey === "ArrowLeft" || directionKey === "ArrowRight";
  scanElements.forEach((el) => {
    if (el === current) return;
    // การเลื่อนซ้าย/ขวาในแถวปุ่ม player อย่าให้กระโดดออกนอกแถว:
    // - seekbar เต็มความกว้าง จุดกึ่งกลางอยู่กลางจอ
    // - ปุ่ม back ใน #player-header มุมซ้ายบน (บังเอิญ x ใกล้ปุ่มซ้ายสุด เลยแย่งชนะทั้งที่อยู่คนละแถว)
    // ทั้งคู่เข้าถึงด้วยปุ่มขึ้น/ลงแทน
    if (horizontal && (el.id === "player-seek" || el.closest?.("#player-header")))
      return;
    const rect = el.getBoundingClientRect();
    const center = {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
    const dx = center.x - currentCenter.x;
    const dy = center.y - currentCenter.y;

    let primary = 0;
    let cross = 0;
    if (directionKey === "ArrowRight" && dx > 2) {
      primary = dx;
      cross = Math.abs(dy);
    } else if (directionKey === "ArrowLeft" && dx < -2) {
      primary = -dx;
      cross = Math.abs(dy);
    } else if (directionKey === "ArrowDown" && dy > 2) {
      primary = dy;
      cross = Math.abs(dx);
    } else if (directionKey === "ArrowUp" && dy < -2) {
      primary = -dy;
      cross = Math.abs(dx);
    } else return;

    const score = primary * 1000 + cross;
    if (score < bestScore) {
      best = el;
      bestScore = score;
    }
  });

  if (best) focusTVElement(best);
}

/** ให้ผู้เรียก render กำหนดจุดโฟกัสหลัง re-render เองได้ (เช่น pagination ที่ไม่อยากให้เด้งไปการ์ดแรก) */
let pendingGridFocus = null;

/** เลือกปุ่มบน pagination "ด้านบน" (ในแถวหัว) ตามปุ่มที่กด — ใช้หลังเปลี่ยนหน้า
 *  intent: "number" | "first" | "prev" | "next" | "last" */
function resolvePaginationFocus(intent) {
  const topNav = gridView.querySelector(".section-header .pagination");
  const nav = topNav || gridView.querySelector(".pagination");
  if (!nav) return null;
  if (intent && intent !== "number") {
    const btn = nav.querySelector(".page-" + intent);
    if (btn && !btn.disabled) return btn; // ปุ่ม nav ที่กด (ถ้ายังกดต่อได้)
  }
  // เลข page ที่กด (active) หรือปุ่มที่ยังใช้ได้ตัวแรก
  return (
    nav.querySelector(".page-number.active") ||
    nav.querySelector(".page-number") ||
    nav.querySelector(".page-btn:not([disabled])")
  );
}

function queueFocusRefresh() {
  clearTimeout(focusRefreshTimer);
  focusRefreshTimer = setTimeout(() => {
    const elements = getTVFocusableElements();
    if (!elements.length) return;

    if (pendingGridFocus) {
      const target = pendingGridFocus();
      pendingGridFocus = null;
      if (target && isTVFocusable(target)) {
        focusTVElement(target);
        return;
      }
    }

    const preferred = !playerOverlay.classList.contains("hidden")
      ? !qualityMenu.classList.contains("hidden")
        ? qualityMenuList.querySelector(".quality-item.active") ||
          qualityMenuList.querySelector(".quality-item")
        : !epPanel.classList.contains("hidden")
        ? epPanelGrid.querySelector(".ep-card.active") ||
          epPanelGrid.querySelector(".ep-card")
        : btnPlayPause
      : gridView.classList.contains("hidden")
        ? logo
        : document.querySelector(".card") ||
          document.querySelector(".section-back-btn") ||
          logo;

    focusTVElement(isTVFocusable(preferred) ? preferred : elements[0]);
  }, 0);
}

/* ===== Render node ===== */
function renderNode(node, title, options = {}) {
  const { page = null, sort = null, chunk = 0 } = options;
  lastNode = node;
  lastTitle = title;
  updateBreadcrumb(title);

  if (node.groups?.length) {
    // Hide private categories until unlocked
    const visibleGroups = privateUnlocked
      ? node.groups
      : node.groups.filter((g) => !g.private);
    const renderableNode =
      visibleGroups.length !== node.groups.length
        ? { ...node, groups: visibleGroups }
        : node;
    currentPage = typeof page === "number" ? page : 0;
    currentSortOrder = sort === "az" ? "az" : "za";
    renderGroups(renderableNode.groups, title, renderableNode);
  } else if (node.stations?.length && node.browsable) {
    // Browsable station list (e.g. AV) — explicitly flagged with "browsable": true
    currentPage = typeof page === "number" ? page : 0;
    currentSortOrder = sort === "za" ? "za" : "az";
    renderBrowsableStations(node.stations, title, node);
  } else if (node.stations?.length) {
    renderStations(node.stations, node.referer, title, chunk);
  } else {
    showError("ไม่พบข้อมูลใน playlist นี้");
    return;
  }
  showGrid();
}

/** ชื่อที่ใช้ตอนเข้าไปใน group (breadcrumb / navHistory title / sectionTitle ของหน้าตอน) */
function groupNavTitle(group) {
  const sn = group.season_name;
  return sn?.en
    ? sn.th
      ? `${sn.en} [${sn.th}]`
      : sn.en
    : group.name || "...";
}

/* ===== Render group cards (with pagination) ===== */
function renderGroups(groups, sectionTitle, parentNode) {
  currentGroups = groups;
  currentGroupTitle = sectionTitle;
  currentGroupParent = parentNode;
  const extractNum = (name) => {
    const m = String(name || "").match(/\d+/);
    return m ? parseInt(m[0]) : null;
  };
  const allNumeric = groups.every(
    (g) => extractNum(g?.name || g?.info) !== null,
  );
  const hasBadges = groups.some((g) => g.badge);
  // Detect navigation/category pages (no items have date data) → use fixed name asc, hide sort UI
  const hasAnyDateData = groups.some(
    (g) => g && (g.release_date || g.updated_at),
  );
  const effectiveSortMode = hasAnyDateData ? currentSortMode : "alpha";
  const effectiveSortOrder = hasAnyDateData ? currentSortOrder : "az";
  const dateKey =
    effectiveSortMode === "release"
      ? "release_date"
      : effectiveSortMode === "updated"
        ? "updated_at"
        : null;
  const dateAvailable = dateKey && groups.some((g) => g && g[dateKey]);
  const sortedGroups = [...groups].sort((a, b) => {
    // Date modes — only when this list actually has date data (root show list)
    if (dateAvailable) {
      const da = (a && a[dateKey]) || "";
      const db = (b && b[dateKey]) || "";
      if (da || db) {
        if (!da) return 1; // items without date → end
        if (!db) return -1;
        const diff = da.localeCompare(db);
        if (diff !== 0) return effectiveSortOrder === "za" ? -diff : diff;
      }
      // tie → fall through to name sort
    }
    // ถ้ามี badge (เช่น "ภาค 1", "ภาค 2") → sort ตาม badge number ก่อน
    if (hasBadges) {
      const ba = extractNum(a.badge) ?? Infinity;
      const bb = extractNum(b.badge) ?? Infinity;
      if (ba !== bb) return effectiveSortOrder === "za" ? bb - ba : ba - bb;
    }
    const nameA = String(a?.name || a?.info || "").toLowerCase();
    const nameB = String(b?.name || b?.info || "").toLowerCase();
    if (allNumeric) {
      const diff = extractNum(nameA) - extractNum(nameB);
      return effectiveSortOrder === "za" ? -diff : diff;
    }
    return effectiveSortOrder === "za"
      ? nameB.localeCompare(nameA)
      : nameA.localeCompare(nameB);
  });

  const total = sortedGroups.length;
  const totalPages = Math.ceil(total / PAGE_SIZE);
  currentPage = Math.max(0, Math.min(currentPage, totalPages - 1));
  const start = currentPage * PAGE_SIZE;
  const pageGroups = sortedGroups.slice(start, start + PAGE_SIZE);

  const normalizedSectionTitle = String(sectionTitle || "")
    .trim()
    .toLowerCase();
  const showCountInTitle =
    normalizedSectionTitle === "the series" ||
    normalizedSectionTitle === "the movies" ||
    normalizedSectionTitle === "movies" ||
    normalizedSectionTitle === "series";

  const paginationNav = renderPaginationNav(currentPage, totalPages);
  gridView.innerHTML = `${renderSectionHeader(sectionTitle, {
    withSort: hasAnyDateData,
    sort: effectiveSortOrder,
    sortMode: effectiveSortMode,
    withSortMode: hasAnyDateData,
    count: showCountInTitle ? total : null,
    // ในแอป: เพิ่ม pagination ในแถวบน (กึ่งกลาง ระหว่าง title กับปุ่ม sort) — ยังคงมีด้านล่างด้วย
    paginationHtml: IS_NATIVE_APP ? paginationNav : "",
  })}
    <div class="card-grid portrait"></div>
    ${paginationNav}`;

  const grid = gridView.querySelector(".card-grid");
  document
    .getElementById("section-back")
    ?.addEventListener("click", goBackOneStep);

  pageGroups.forEach((group) => {
    const sn = group.season_name;
    const displayName = sn?.en
      ? sn.th
        ? `${sn.en} [${sn.th}]`
        : sn.en
      : group.name || group.info || "ไม่มีชื่อ";
    const isTrack = Array.isArray(group.stations) && !group.groups;
    // Season-level card: this `group` is a season with nested tracks (each carrying stations).
    // Derive a per-season completion summary so the card shows "จบแล้ว" / "ยังไม่จบ" /
    // "{trackName} ยังไม่จบ" based on which tracks are/aren't done.
    const isSeasonGroup =
      !isTrack &&
      Array.isArray(group.groups) &&
      group.groups.length > 0 &&
      group.groups.every((t) => t && Array.isArray(t.stations));
    let seasonCompletion = null;
    if (isSeasonGroup) {
      const incomplete = group.groups
        .filter((t) => t.status !== "completed")
        .map((t) => t.name || "");
      const complete = group.groups
        .filter((t) => t.status === "completed")
        .map((t) => t.name || "");
      seasonCompletion =
        incomplete.length === 0
          ? { status: "completed" }
          : { status: "incomplete", incomplete, complete };
    }
    const card = makeCard({
      name: displayName,
      image: group.image,
      sub: group.author && group.author !== "Bank_" ? group.author : null,
      landscape: false,
      badge: group.badge || (sn?.en ? group.name || null : null),
      seasonCount:
        typeof group.season_count === "number" ? group.season_count : null,
      partCount: typeof group.part_count === "number" ? group.part_count : null,
      completion: group.completion || null,
      seasonCompletion,
      status: isTrack
        ? group.status === "completed"
          ? "completed"
          : "ongoing"
        : null,
    });

    card.dataset.groupName = group.name || group.info || "";
    card.addEventListener("click", () => {
      if (searchReturnState) clearSearchReturnState();
      const prevNode = { groups, referer: null };
      navHistory.push({
        node: prevNode,
        title: sectionTitle,
        page: currentPage,
        sort: currentSortOrder,
        url: lastFetchUrl || null,
        focusIdx: [...grid.querySelectorAll(".card")].indexOf(card),
      });
      const navTitle = groupNavTitle(group);
      if (group.url && !group.groups && !group.stations) {
        fetchAndRender(group.url, navTitle);
      } else {
        lastFetchUrl = null; // inline sub-group, no URL to re-fetch
        renderNode(group, navTitle);
      }
    });

    grid.appendChild(card);
  });

  if (totalPages > 1) {
    const goToPage = (targetPage, focusIntent) => {
      const clamped = Math.max(0, Math.min(targetPage, totalPages - 1));
      if (clamped === currentPage) return;
      currentPage = clamped;
      // หลัง re-render ให้โฟกัสปุ่ม pagination ด้านบน (ตามปุ่มที่กด) แทนการ์ดแรก
      // focusTVElement จะ scroll ขึ้นไปหา pagination ด้านบนเอง
      pendingGridFocus = () => resolvePaginationFocus(focusIntent);
      renderGroups(currentGroups, currentGroupTitle, currentGroupParent);
      showGrid();
    };
    wirePaginationButtons(goToPage, totalPages);
  }

  gridView.querySelector(".sort-mode-toggle")?.addEventListener("click", () => {
    const modes = ["alpha", "release", "updated"];
    const i = modes.indexOf(currentSortMode);
    currentSortMode = modes[(i + 1) % modes.length];
    currentPage = 0;
    renderGroups(currentGroups, currentGroupTitle, currentGroupParent);
  });

  gridView
    .querySelector(".sort-order-toggle")
    ?.addEventListener("click", () => {
      currentSortOrder = currentSortOrder === "az" ? "za" : "az";
      currentPage = 0;
      renderGroups(currentGroups, currentGroupTitle, currentGroupParent);
      showGrid();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
}

function getPaginationItems(totalPages, activePageIdx) {
  const windowSize = IS_NATIVE_APP ? 3 : 5;
  if (totalPages <= windowSize)
    return Array.from({ length: totalPages }, (_, i) => i + 1);

  let start = activePageIdx - Math.floor(windowSize / 2);
  start = Math.max(0, Math.min(start, totalPages - windowSize));
  return Array.from({ length: windowSize }, (_, i) => start + i + 1);
}

// Returns `<nav id="pagination">...</nav>` markup, or "" if totalPages <= 1.
// First/Last buttons appear only when totalPages > PAGINATION_FIRST_LAST_THRESHOLD.
function renderPaginationNav(currentPage, totalPages) {
  if (totalPages <= 1) return "";
  const pageItems = getPaginationItems(totalPages, currentPage);
  const atFirst = currentPage === 0;
  const atLast = currentPage >= totalPages - 1;
  const showFirstLast = totalPages > PAGINATION_FIRST_LAST_THRESHOLD;
  const firstBtn = showFirstLast
    ? `<button class="page-btn page-nav page-first" ${atFirst ? "disabled" : ""} aria-label="หน้าแรก">${PAGINATION_ICON_FIRST}</button>`
    : "";
  const lastBtn = showFirstLast
    ? `<button class="page-btn page-nav page-last" ${atLast ? "disabled" : ""} aria-label="หน้าสุดท้าย">${PAGINATION_ICON_LAST}</button>`
    : "";
  const nums = pageItems
    .map((p) => {
      const isActive = p === currentPage + 1;
      return `<button class="page-btn page-number${isActive ? " active" : ""}" data-page="${p - 1}" ${isActive ? 'aria-current="page"' : ""} aria-label="หน้า ${p}">${p}</button>`;
    })
    .join("");
  // ใช้ class (ไม่ใช่ id) เพราะ pagination อาจแสดง 2 ที่พร้อมกัน (บนหัว + ล่าง) ในแอป — id ห้ามซ้ำ
  return `<nav class="pagination" aria-label="Pagination">
      ${firstBtn}
      <button class="page-btn page-nav page-prev" ${atFirst ? "disabled" : ""} aria-label="หน้าก่อนหน้า">${PAGINATION_ICON_PREV}</button>
      <div class="page-numbers">${nums}</div>
      <button class="page-btn page-nav page-next" ${atLast ? "disabled" : ""} aria-label="หน้าถัดไป">${PAGINATION_ICON_NEXT}</button>
      ${lastBtn}
    </nav>`;
}

// Wire click handlers for pagination buttons (First/Prev/Numbers/Next/Last).
// `goToPage(pageIdx)` is the caller's per-render-context handler.
function wirePaginationButtons(goToPage, totalPages) {
  // ต่อ handler ให้ทุกชุด (บน+ล่าง) ด้วย querySelectorAll เพราะเปลี่ยนจาก id เป็น class แล้ว
  const wireAll = (selector, handler) =>
    gridView
      .querySelectorAll(selector)
      .forEach((btn) => btn.addEventListener("click", handler));
  wireAll(".page-first", () => goToPage(0, "first"));
  wireAll(".page-prev", () => goToPage(currentPage - 1, "prev"));
  wireAll(".page-next", () => goToPage(currentPage + 1, "next"));
  wireAll(".page-last", () => goToPage(totalPages - 1, "last"));
  gridView.querySelectorAll(".page-number").forEach((btn) => {
    btn.addEventListener("click", () =>
      goToPage(Number(btn.dataset.page), "number"),
    );
  });
}

function renderSectionHeader(title, options = {}) {
  const {
    withSort = false,
    sort = "az",
    count = null,
    withFilter = false,
    sortMode = "alpha",
    withSortMode = false,
    paginationHtml = "",
  } = options;
  const canGoBack = navHistory.length > 0;
  const splitTitle = splitCardTitle(title);
  const titleMain =
    typeof count === "number"
      ? `${splitTitle.main} (${count})`
      : splitTitle.main;
  let sortIcon, sortLabel;
  if (sortMode === "release" || sortMode === "updated" || sortMode === "date") {
    sortIcon =
      sort === "za"
        ? `<i class="fi fi-rr-calendar-arrow-up" aria-hidden="true"></i>`
        : `<i class="fi fi-rr-calendar-arrow-down" aria-hidden="true"></i>`;
    sortLabel = sort === "za" ? "เก่าสุดก่อน" : "ใหม่สุดก่อน";
  } else {
    sortIcon =
      sort === "za"
        ? `<i class="fi fi-sr-sort-alpha-up" aria-hidden="true"></i>`
        : `<i class="fi fi-sr-sort-alpha-down" aria-hidden="true"></i>`;
    sortLabel = sort === "za" ? "เรียง Z ไป A" : "เรียง A ไป Z";
  }

  const sortModeMeta = {
    alpha: { icon: "fi-rr-text", label: "ชื่อ" },
    release: { icon: "fi-rr-calendar", label: "วันออกอากาศ" },
    updated: { icon: "fi-rr-time-quarter-past", label: "อัปเดตล่าสุด" },
  };
  const modeInfo = sortModeMeta[sortMode] || sortModeMeta.alpha;
  const modeBtnHtml = withSortMode
    ? `<button class="sort-mode-toggle" aria-label="โหมดเรียง: ${modeInfo.label}" title="โหมดเรียง: ${modeInfo.label}"><i class="fi ${modeInfo.icon}" aria-hidden="true"></i></button>`
    : "";

  const filterHtml = withFilter
    ? `
    <div class="av-filter-group">
      <button id="av-filter-genre-btn" class="av-filter-btn${avActiveGenre ? " active" : ""}">${avActiveGenre ? esc(avActiveGenre) + " ✕" : "หมวดหมู่ ▾"}</button>
      <div id="av-filter-genre-dropdown" class="av-filter-dropdown hidden"></div>
    </div>
    <div class="av-filter-group">
      <button id="av-filter-actress-btn" class="av-filter-btn${avActiveActress ? " active" : ""}">${avActiveActress ? esc(avActiveActress) + " ✕" : "นักแสดง ▾"}</button>
      <div id="av-filter-actress-dropdown" class="av-filter-dropdown right hidden"></div>
    </div>
    ${avActiveGenre || avActiveActress ? `<button id="av-filter-clear" class="av-filter-clear-btn">ล้าง</button>` : ""}
  `
    : "";

  return `<div class="section-header">
    ${canGoBack ? `<button id="section-back" class="section-back-btn" aria-label="ย้อนกลับ">${SECTION_BACK_ICON}</button>` : ""}
    <h2 class="section-title">
      <span class="section-title-main">${esc(titleMain)}</span>
      ${splitTitle.th ? `<span class="section-title-th">${esc(splitTitle.th)}</span>` : ""}
    </h2>
    ${paginationHtml}
    ${withSort || withFilter ? `<div class="section-header-right">${filterHtml}${modeBtnHtml}${withSort ? `<button class="sort-order-toggle" aria-label="${sortLabel}" title="${sortLabel}">${sortIcon}</button>` : ""}</div>` : ""}
  </div>`;
}

function goBackOneStep() {
  if (searchReturnState) {
    const state = searchReturnState;
    searchReturnState = null;
    preSearchState = null;
    navHistory = state.history;
    renderNode(state.node, state.title, { page: state.page, sort: state.sort });
    searchInput.value = state.query || "";
    searchClear.classList.toggle("hidden", !searchInput.value.trim());
    closeSearch();
    showGrid();
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }

  const prev = navHistory.pop();
  if (!prev) return;
  /** กลับมาแล้ว focus การ์ดเรื่องที่เลือกไว้ (สำคัญกับรีโมท TV) แทนการ์ดแรก */
  const restoreCard = prev.focusIdx >= 0 || prev.focusName != null;
  if (restoreCard)
    pendingGridFocus = () => {
      const cards = gridView.querySelectorAll(".card");
      const byName =
        prev.focusName != null &&
        Array.from(cards).find((c) => c.dataset.groupName === prev.focusName);
      return byName || cards[prev.focusIdx];
    };
  if (prev.url) {
    fetchAndRender(prev.url, prev.title, false, null, {
      page: prev.page,
      sort: prev.sort,
    });
  } else {
    renderNode(prev.node, prev.title, { page: prev.page, sort: prev.sort });
    showGrid();
  }
  if (!restoreCard) window.scrollTo({ top: 0, behavior: "smooth" });
}

/* ===== Render episode cards ===== */
/** แถบเลือกช่วงตอน — แสดงเฉพาะเรื่องที่ตอนเกิน EPISODE_CHUNK_SIZE
 *  วางทั้งบนและล่างกริด (เหมือน pagination ของหน้ารายการ) เพราะช่วงละ 100 ตอน
 *  = ~25 แถว ถ้ามีแต่ด้านบนจะต้องกดขึ้นยาวมากกว่าจะเปลี่ยนช่วงได้ */
function renderEpisodeRangeBar(total, activeChunk, pos) {
  const chunkCount = Math.ceil(total / EPISODE_CHUNK_SIZE);
  let chips = "";
  for (let c = 0; c < chunkCount; c++) {
    const from = c * EPISODE_CHUNK_SIZE + 1;
    const to = Math.min((c + 1) * EPISODE_CHUNK_SIZE, total);
    chips += `<button class="range-chip${c === activeChunk ? " active" : ""}" data-chunk="${c}" aria-label="ตอน ${from} ถึง ${to}">${from}-${to}</button>`;
  }
  return `<nav class="range-bar" data-pos="${pos}" aria-label="ช่วงตอน">${chips}</nav>`;
}

/** รายการตอนที่ grid แสดงอยู่ล่าสุด — ใช้ตอนปิด player เพื่อกลับมา focus ตอนที่เล่นค้างไว้ */
let stationsView = null;

function renderStations(stations, referer, sectionTitle, chunkIndex = 0) {
  stationsView = { stations, referer, sectionTitle };
  const total = stations.length;
  const useChunks = total > EPISODE_CHUNK_SIZE;
  const chunkCount = useChunks ? Math.ceil(total / EPISODE_CHUNK_SIZE) : 1;
  const chunk = Math.max(0, Math.min(chunkIndex, chunkCount - 1));
  const start = useChunks ? chunk * EPISODE_CHUNK_SIZE : 0;
  const end = useChunks ? Math.min(start + EPISODE_CHUNK_SIZE, total) : total;

  gridView.innerHTML = `${renderSectionHeader(sectionTitle)}
    ${useChunks ? renderEpisodeRangeBar(total, chunk, "top") : ""}
    <div class="card-grid landscape"></div>
    ${useChunks ? renderEpisodeRangeBar(total, chunk, "bottom") : ""}`;

  const grid = gridView.querySelector(".card-grid");
  document
    .getElementById("section-back")
    ?.addEventListener("click", goBackOneStep);

  // เดินด้วย index จริงของ stations เสมอ — openPlayer ใช้ index นี้หาตอนถัดไป
  for (let i = start; i < end; i++) {
    const station = stations[i];
    const card = makeCard({
      name: station.name || `ตอนที่ ${i + 1}`,
      image: station.image,
      sub: null,
      landscape: true,
    });
    card.dataset.epIndex = String(i);

    card.addEventListener("click", () => {
      if (searchReturnState) clearSearchReturnState();
      openPlayer(stations, i, referer, sectionTitle);
    });

    grid.appendChild(card);
  }

  if (!useChunks) return;
  gridView.querySelectorAll(".range-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = Number(btn.dataset.chunk);
      if (next === chunk) return;
      const pos = btn.closest(".range-bar")?.dataset.pos || "top";
      renderStations(stations, referer, sectionTitle, next);
      // re-render แล้ว DOM เดิมหาย — โฟกัสชิปช่วงใหม่ของแถบฝั่งเดิมที่กดมา
      // (ถ้าโฟกัสแถบบนเสมอ คนที่กดจากแถบล่างจะถูกเด้งไปคนละที่)
      const active = gridView.querySelector(
        `.range-bar[data-pos="${pos}"] .range-chip.active`,
      );
      if (active) focusTVElement(active);
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });
}

/* ===== Render browsable stations (AV-like) with sort, pagination ===== */
let browseAllStations = []; // original full list (never overwritten by search filter)
let browseFilteredStations = []; // currently displayed (filtered or full)
let browseTitle = "";
let browseParentNode = null;

/* ===== Hover preview for AV cards ===== */
const PREVIEW_BLOB_CACHE = new Map(); // previewUrl → blob URL (session lifetime)
const PREVIEW_HOVER_DELAY = 400;

function derivePreviewUrl(coverUrl) {
  if (!coverUrl) return null;
  const m = String(coverUrl).match(
    /^(https?:\/\/[^/]+)\/img2\/(?:s\d+\/)?([a-f0-9]+)\/([^/?#]+)\/cover\.[a-z]+(?:[?#].*)?$/i,
  );
  if (!m) return null;
  return `${m[1]}/preview/${m[2]}/${m[3]}/preview.mp4`;
}

async function loadPreviewBlobUrl(previewUrl) {
  if (PREVIEW_BLOB_CACHE.has(previewUrl))
    return PREVIEW_BLOB_CACHE.get(previewUrl);
  const res = await fetch(previewUrl);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const blob = new Blob([buf], { type: "video/mp4" });
  const url = URL.createObjectURL(blob);
  PREVIEW_BLOB_CACHE.set(previewUrl, url);
  return url;
}

function attachHoverPreview(card, coverUrl) {
  const previewUrl = derivePreviewUrl(coverUrl);
  if (!previewUrl) return;

  let timer = null;
  let video = null;
  let token = 0;

  const teardown = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    token++;
    if (video) {
      try {
        video.pause();
      } catch {}
      video.remove();
      video = null;
    }
  };

  card.addEventListener("mouseenter", () => {
    if (timer) clearTimeout(timer);
    const myToken = ++token;
    timer = setTimeout(async () => {
      try {
        const blobUrl = await loadPreviewBlobUrl(previewUrl);
        if (myToken !== token) return;

        const thumb = card.querySelector(
          "img.card-thumb, .card-thumb-placeholder",
        );
        if (!thumb) return;
        const wrap = thumb.parentElement;
        if (!wrap) return;
        if (getComputedStyle(wrap).position === "static")
          wrap.style.position = "relative";

        video = document.createElement("video");
        video.className = "card-preview-video";
        video.src = blobUrl;
        video.autoplay = true;
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        wrap.appendChild(video);
        video.play().catch(() => {});
      } catch {
        /* silent fail: 404 / network */
      }
    }, PREVIEW_HOVER_DELAY);
  });

  card.addEventListener("mouseleave", teardown);
}

function renderBrowsableStations(
  stations,
  sectionTitle,
  parentNode,
  { isFilter = false } = {},
) {
  if (!isFilter) browseAllStations = stations; // only update full list when NOT a search filter
  browseFilteredStations = stations;
  browseTitle = sectionTitle;
  browseParentNode = parentNode;

  // Sort by release_date (newest first = default "az", oldest first = "za")
  const sorted = [...stations].sort((a, b) => {
    const dateA = a.meta?.release_date || "0000-00-00";
    const dateB = b.meta?.release_date || "0000-00-00";
    return currentSortOrder === "za"
      ? dateA.localeCompare(dateB)
      : dateB.localeCompare(dateA);
  });

  const total = sorted.length;
  const totalPages = Math.ceil(total / PAGE_SIZE) || 1;
  currentPage = Math.max(0, Math.min(currentPage, totalPages - 1));
  const start = currentPage * PAGE_SIZE;
  const pageStations = sorted.slice(start, start + PAGE_SIZE);

  gridView.innerHTML = `${renderSectionHeader(sectionTitle, {
    withSort: true,
    withFilter: true,
    sortMode: "date",
    sort: currentSortOrder,
    count: total,
  })}
    <div class="card-grid landscape"></div>
    ${renderPaginationNav(currentPage, totalPages)}`;

  const grid = gridView.querySelector(".card-grid");
  document
    .getElementById("section-back")
    ?.addEventListener("click", goBackOneStep);
  wireAvFilterButtons();

  pageStations.forEach((station) => {
    const globalIdx = stations.indexOf(station);
    const meta = station.meta;
    // Subtitle: actresses only
    let sub = null;
    if (meta?.actresses) {
      sub = Array.isArray(meta.actresses)
        ? meta.actresses.join(", ")
        : meta.actresses;
    }
    // Badge: top-level key e.g. "Uncensored Leaked"
    const badge = station.badge || null;

    const card = makeCard({
      name: station.name || "ไม่มีชื่อ",
      image: station.image,
      sub,
      landscape: true,
      badge,
    });

    attachHoverPreview(card, station.image);

    card.addEventListener("click", () => {
      if (searchReturnState) clearSearchReturnState();
      openPlayer(stations, globalIdx, null, sectionTitle, {
        allowShuffle: true,
      });
    });

    grid.appendChild(card);
  });

  // Pagination (use filtered list to keep search results intact)
  if (totalPages > 1) {
    const goToPage = (p, focusIntent) => {
      currentPage = Math.max(0, Math.min(p, totalPages - 1));
      pendingGridFocus = () => resolvePaginationFocus(focusIntent);
      renderBrowsableStations(
        browseFilteredStations,
        browseTitle,
        browseParentNode,
        { isFilter: true },
      );
      showGrid();
    };
    wirePaginationButtons(goToPage, totalPages);
  }

  // Sort toggle
  gridView
    .querySelector(".sort-order-toggle")
    ?.addEventListener("click", () => {
      currentSortOrder = currentSortOrder === "az" ? "za" : "az";
      currentPage = 0;
      renderBrowsableStations(
        browseFilteredStations,
        browseTitle,
        browseParentNode,
        { isFilter: true },
      );
      showGrid();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
}

/* ===== Make Card element ===== */
// Build the completion-status badge text from a `completion` object.
// completion = { status: 'completed' } → "จบแล้ว"
// completion = { status: 'incomplete', season: N, track: 'th'|'sub'|null }
//   single season (N===1): "ยังไม่จบ" or "(th) ยังไม่จบ" / "(sub) ยังไม่จบ"
//   multi-season: "S{N} ยังไม่จบ" or "S{N} (th) ยังไม่จบ" / "S{N} (sub) ยังไม่จบ"
function buildCompletionText(completion, seasonCount) {
  if (!completion) return null;
  if (completion.status === "completed") return "จบแล้ว";
  if (completion.status !== "incomplete") return null;
  const trackQual =
    completion.track === "th"
      ? "(th) "
      : completion.track === "sub"
        ? "(sub) "
        : "";
  const sPrefix =
    seasonCount && seasonCount > 1 && completion.season
      ? `S${completion.season} `
      : "";
  return `${sPrefix}${trackQual}ยังไม่จบ`;
}

function makeCard({
  name,
  image,
  sub,
  landscape,
  badge,
  status,
  seasonCount,
  partCount,
  completion,
  seasonCompletion,
}) {
  const card = document.createElement("div");
  card.className = "card";
  card.title = name || "";
  card.tabIndex = 0;
  card.setAttribute("role", "button");
  card.addEventListener("keydown", (e) => {
    if (eventKey(e) === "Enter" || eventKey(e) === " ") {
      // preventDefault กัน DPAD_CENTER สร้าง native click ซ้ำ (จะ push navHistory 2 เท่า)
      // stopPropagation กัน window keydown handler คลิกซ้ำอีก
      e.preventDefault();
      e.stopPropagation();
      e.target.click();
    }
  });

  const thumb = document.createElement(image ? "img" : "div");
  thumb.className = "card-thumb" + (image ? "" : " card-thumb-placeholder");
  if (image) {
    thumb.src = image;
    thumb.alt = name;
    thumb.loading = "lazy";
    thumb.onerror = () => {
      thumb.style.display = "none";
      const ph = document.createElement("div");
      ph.className = "card-thumb card-thumb-placeholder";
      ph.textContent = landscape ? "▶" : "🎬";
      card.insertBefore(ph, card.firstChild);
    };
  } else {
    thumb.textContent = landscape ? "▶" : "🎬";
  }

  const wrapper = document.createElement("div");
  wrapper.className = "card-thumb-wrap";
  wrapper.appendChild(thumb);

  // Top-left badge: season count (series), part count (movie franchise), or generic `badge` text
  let countBadgeText = null;
  if (typeof seasonCount === "number" && seasonCount > 0) {
    countBadgeText = seasonCount === 1 ? "1 Season" : `${seasonCount} Seasons`;
  } else if (typeof partCount === "number" && partCount > 0) {
    countBadgeText = `${partCount} ภาค`;
  }
  const displayBadge = countBadgeText || badge;
  if (displayBadge) {
    const badgeEl = document.createElement("div");
    badgeEl.className = "card-badge";
    badgeEl.textContent = displayBadge;
    wrapper.appendChild(badgeEl);
  }

  // Bottom-right status badge — precedence:
  //   completion (top-level meta from index.txt, with S{n} prefix)
  //   > seasonCompletion (per-season summary inside a series)
  //   > legacy status (innermost track card)
  let statusText = null,
    statusKind = null;
  if (completion) {
    statusText = buildCompletionText(completion, seasonCount);
    statusKind = completion.status === "completed" ? "completed" : "ongoing";
  } else if (seasonCompletion) {
    if (seasonCompletion.status === "completed") {
      statusText = "จบแล้ว";
      statusKind = "completed";
    } else {
      // Show "{trackName} ยังไม่จบ" only when exactly ONE track is incomplete AND another is
      // complete — that's the case the user wants to call out (e.g. "ซับไทย ยังไม่จบ").
      // If both tracks incomplete (or only 1 track in season), fall back to plain "ยังไม่จบ".
      const inc = seasonCompletion.incomplete || [];
      const comp = seasonCompletion.complete || [];
      statusText =
        inc.length === 1 && comp.length >= 1
          ? `${inc[0]} ยังไม่จบ`
          : "ยังไม่จบ";
      statusKind = "ongoing";
    }
  } else if (status === "completed" || status === "ongoing") {
    statusText = status === "completed" ? "จบแล้ว" : "ยังไม่จบ";
    statusKind = status;
  }
  if (statusText) {
    const statusEl = document.createElement("div");
    statusEl.className = `card-status-badge card-status-${statusKind}`;
    statusEl.textContent = statusText;
    wrapper.appendChild(statusEl);
  }
  card.appendChild(wrapper);

  const info = document.createElement("div");
  info.className = "card-info";
  const title = splitCardTitle(name);
  info.innerHTML = `<div class="card-name"><div class="card-name-main">${esc(title.main)}</div>${title.th ? `<div class="card-name-th">${esc(title.th)}</div>` : ""}</div>${sub ? `<div class="card-sub">${esc(sub)}</div>` : ""}`;

  card.appendChild(info);
  return card;
}

function splitCardTitle(name) {
  const raw = String(name || "").trim();
  if (!raw) return { main: "", th: "" };

  const bracketMatch = raw.match(/^(.*?)\s*[\[\(](.+?)[\]\)]\s*$/);
  if (bracketMatch) {
    const main = bracketMatch[1].trim();
    const alt = bracketMatch[2].trim();
    if (main && /[\u0E00-\u0E7F]/.test(alt)) return { main, th: alt };
  }

  return { main: raw, th: "" };
}

/* ===== Breadcrumb ===== */
function updateBreadcrumb(currentTitle) {
  breadcrumb.innerHTML = "";

  navHistory.forEach((entry, i) => {
    const span = document.createElement("span");
    span.className = "breadcrumb-item";
    span.textContent = splitCardTitle(entry.title).main;
    span.tabIndex = 0;
    span.setAttribute("role", "button");
    span.addEventListener("click", () => {
      navHistory = navHistory.slice(0, i);
      if (entry.url) {
        currentPage = entry.page || 0;
        currentSortOrder = entry.sort || "az";
        fetchAndRender(entry.url, entry.title);
      } else {
        renderNode(entry.node, entry.title, {
          page: entry.page,
          sort: entry.sort,
        });
      }
    });
    span.addEventListener("keydown", (e) => {
      if (eventKey(e) === "Enter" || eventKey(e) === " ") {
        e.preventDefault();
        span.click();
      }
    });
    breadcrumb.appendChild(span);

    const sep = document.createElement("span");
    sep.className = "breadcrumb-sep";
    sep.textContent = "›";
    breadcrumb.appendChild(sep);
  });

  const current = document.createElement("span");
  const splitCurrent = splitCardTitle(currentTitle);
  current.className =
    "breadcrumb-item active" + (splitCurrent.th ? " has-subline" : "");
  if (splitCurrent.th) {
    current.innerHTML = `${esc(splitCurrent.main)}<span class="breadcrumb-item-th">${esc(splitCurrent.th)}</span>`;
  } else {
    current.textContent = currentTitle;
  }
  breadcrumb.appendChild(current);
}

/* ===== Player ===== */
function normalizeKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[‐‑‒–—−]/g, "-");
}

function buildCrossSeasonQueue(languageTitle, inheritedReferer) {
  const seasonEntry = navHistory[navHistory.length - 1];
  const seriesEntry = navHistory[navHistory.length - 2];
  const seasonGroups = seriesEntry?.node?.groups;
  if (!Array.isArray(seasonGroups) || seasonGroups.length === 0)
    return { queue: [], seasons: [] };
  if (!Array.isArray(seasonEntry?.node?.groups))
    return { queue: [], seasons: [] };

  const langKey = normalizeKey(languageTitle);
  const queue = [];
  const seasons = [];

  seasonGroups.forEach((season) => {
    const langs = Array.isArray(season?.groups) ? season.groups : [];
    const matchedLang = langs.find(
      (lang) => normalizeKey(lang.name || lang.info) === langKey,
    );
    if (
      !matchedLang ||
      !Array.isArray(matchedLang.stations) ||
      matchedLang.stations.length === 0
    )
      return;

    const groupReferer =
      matchedLang.referer ?? season.referer ?? inheritedReferer ?? null;
    const seasonTitle =
      season.name || season.info || `Season ${seasons.length + 1}`;
    seasons.push({
      title: seasonTitle,
      stations: matchedLang.stations,
      referer: groupReferer,
    });
    matchedLang.stations.forEach((station, localIndex) => {
      queue.push({
        station,
        stations: matchedLang.stations,
        localIndex,
        referer: station.referer ?? groupReferer,
        seasonTitle,
      });
    });
  });

  return { queue, seasons };
}

const MOVIE_PART_RE = /^ภาค\s*\d+/;

/**
 * ตรวจว่า player ถูกเปิดจากหนัง franchise หลายภาคหรือไม่
 * เงื่อนไข: parent (navHistory ล่าสุด) มี groups ที่เป็น "ภาค N" ตั้งแต่ 2 ภาคขึ้นไป
 * (แยกออกจากหน้า index รวมหนัง ที่การ์ดเป็นชื่อเรื่อง ไม่ใช่ "ภาค N")
 * @returns {Array|null} รายการ part groups ตามลำดับ หรือ null ถ้าไม่ใช่
 */
function detectMovieParts() {
  const parentEntry = navHistory[navHistory.length - 1];
  const groups = parentEntry?.node?.groups;
  if (!Array.isArray(groups) || groups.length < 2) return null;
  const partish = groups.filter(
    (g) =>
      g && (MOVIE_PART_RE.test(g.badge || "") || MOVIE_PART_RE.test(g.name || "")),
  );
  return partish.length >= 2 ? groups : null;
}

async function fetchPartStations(url) {
  if (moviePartCache[url]) return moviePartCache[url];
  try {
    const { data, sourceUrl } = await fetchJSON(url);
    const node = normalizePlaylistNode(data, sourceUrl);
    const stations = node.stations?.length
      ? node.stations
      : node.groups?.[0]?.stations || [];
    moviePartCache[url] = stations;
    return stations;
  } catch {
    return [];
  }
}

/**
 * โหลด stations ของทุกภาค (fetch ไฟล์ภาคที่เป็น url, ใช้ inline/ปัจจุบันถ้ามี)
 * @returns {{seasons: Array}} seasons: [{ title: badge, partTitle: fullName, stations, referer, image }]
 */
async function buildMoviePartData(inheritedReferer, groups, currentStationsRef) {
  const resolved = await Promise.all(
    groups.map(async (part, i) => {
      const badge = part.badge || part.name || `ภาค ${i + 1}`;
      const partTitle = part.name || badge;
      const isCurrent =
        (part.url && normalizeKey(part.url) === normalizeKey(lastFetchUrl)) ||
        normalizeKey(part.name) === normalizeKey(playerSectionTitle);
      let stations;
      if (Array.isArray(part.stations) && part.stations.length)
        stations = part.stations;
      else if (isCurrent) stations = currentStationsRef;
      else if (part.url) stations = await fetchPartStations(part.url);
      else stations = [];
      return {
        title: badge,
        partTitle,
        stations,
        referer: part.referer ?? inheritedReferer ?? null,
        image: part.image,
      };
    }),
  );
  return { seasons: resolved.filter((s) => s.stations.length) };
}

/** สร้าง Next/Prev queue = track เสียงเดียวกันข้ามทุกภาค (ภาคที่ไม่มี track นั้นถูกข้าม) */
function buildMoviePartQueue(seasons, trackName) {
  const key = normalizeKey(trackName);
  const queue = [];
  seasons.forEach((season) => {
    const idx = season.stations.findIndex(
      (s) => normalizeKey(s.name) === key,
    );
    if (idx < 0) return;
    const st = season.stations[idx];
    queue.push({
      station: st,
      stations: season.stations,
      localIndex: idx,
      referer: st.referer ?? season.referer,
      seasonTitle: season.title,
      partTitle: season.partTitle,
    });
  });
  return queue;
}

function rebuildMoviePartQueue(trackName) {
  moviePartQueueTrack = trackName;
  crossSeasonQueue = buildMoviePartQueue(crossSeasonSeasons, trackName);
  crossSeasonIndex = crossSeasonQueue.findIndex(
    (item) =>
      item.stations === currentStations && item.localIndex === currentIndex,
  );
}

/**
 * โหมดสุ่ม: ◀/▶ เดินตามประวัติที่เล่นจริงก่อน (สูงสุด SHUFFLE_TRAIL_MAX เรื่อง)
 * พ้นปลายประวัติแล้ว ▶ สุ่มเรื่องที่ยังไม่เคยเล่นตั้งแต่เปิดโหมดสุ่ม — เล่นครบทุกเรื่องแล้วเริ่มรอบใหม่
 */
function resolveShuffleStation(step) {
  if (step < 0) return shuffleTrailPos > 0 ? shuffleTrail[shuffleTrailPos - 1] : null;
  if (shuffleTrailPos < shuffleTrail.length - 1) return shuffleTrail[shuffleTrailPos + 1];
  const current = currentStations[currentIndex];
  let pool = currentStations.filter((st) => !shufflePlayed.has(st));
  if (!pool.length) {
    shufflePlayed = new Set([current]);
    pool = currentStations.filter((st) => st !== current);
  }
  const previous = shuffleTrail[shuffleTrailPos - 1];
  if (pool.length > 1) pool = pool.filter((st) => st !== previous);
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
}

/** บันทึกเรื่องที่เริ่มเล่นในโหมดสุ่ม — เดินหน้า/ถอยในประวัติ หรือต่อท้ายประวัติถ้าเป็นเรื่องใหม่ */
function recordShufflePlay(station) {
  if (!shuffleMode || !station) return;
  if (shuffleTrail[shuffleTrailPos] === station) return;
  if (shuffleTrail[shuffleTrailPos + 1] === station) {
    shuffleTrailPos++;
    return;
  }
  if (shuffleTrailPos > 0 && shuffleTrail[shuffleTrailPos - 1] === station) {
    shuffleTrailPos--;
    return;
  }
  shufflePlayed.add(station);
  shuffleTrail = shuffleTrail.slice(0, shuffleTrailPos + 1);
  shuffleTrail.push(station);
  if (shuffleTrail.length > SHUFFLE_TRAIL_MAX) shuffleTrail.shift();
  shuffleTrailPos = shuffleTrail.length - 1;
}

/**
 * สลับรายการที่ player ใช้ — โหมดสุ่ม (AV) ใช้รายการทั้งหมดแทนผลค้นหา ปิดสุ่มกลับไปรายการตอนเปิด player
 * คงเรื่องที่กำลังเล่นไว้ (ถ้าไม่มีในรายการปลายทาง ใช้รายการทั้งหมดต่อ)
 */
function applyShuffleStationList() {
  const current = currentStations[currentIndex];
  const full = isAvMode && browseAllStations.length ? browseAllStations : playerBaseStations;
  let next = shuffleMode ? full : playerBaseStations;
  if (!next.includes(current)) next = full.includes(current) ? full : currentStations;
  currentStations = next;
  currentIndex = Math.max(0, currentStations.indexOf(current));
}

/** เริ่มประวัติการสุ่มใหม่จากเรื่องที่กำลังเล่น */
function resetShuffleState() {
  const current = shuffleMode ? currentStations[currentIndex] : null;
  shuffleTrail = current ? [current] : [];
  shuffleTrailPos = current ? 0 : -1;
  shufflePlayed = new Set(current ? [current] : []);
}

function resolveAdjacentEpisode(step) {
  if (shuffleMode && currentStations.length > 1) {
    const target = resolveShuffleStation(step);
    const index = target ? currentStations.indexOf(target) : -1;
    return index >= 0 ? { type: "local", index } : null;
  }

  // Movie parts: ⏭/⏮ ต้องข้ามภาคตาม track เสียงเดิม ไม่เดินภายในภาค (พากย์→ซับ)
  if (!moviePartMode) {
    const localIndex = currentIndex + step;
    if (localIndex >= 0 && localIndex < currentStations.length) {
      return { type: "local", index: localIndex };
    }
  }

  if (crossSeasonIndex >= 0) {
    const queueIndex = crossSeasonIndex + step;
    if (queueIndex >= 0 && queueIndex < crossSeasonQueue.length) {
      return { type: "queue", queueIndex };
    }
  }

  return null;
}

function playEpisodeFromQueue(queueIndex) {
  const item = crossSeasonQueue[queueIndex];
  if (!item) return;
  crossSeasonIndex = queueIndex;
  currentStations = item.stations;
  currentSeasonTitle = item.seasonTitle || currentSeasonTitle;
  playEpisode(item.localIndex, item.referer);
}

function openPlayer(
  stations,
  index,
  inheritedReferer,
  languageTitle = "",
  { allowShuffle = false } = {},
) {
  currentStations = stations;
  playerBaseStations = stations;
  currentIndex = index;
  upnextCancelled = false;
  // Shuffle only available for AV (browsable) playlists
  isAvMode = allowShuffle;
  updateSeekButtonTitles();
  btnShuffle.hidden = !allowShuffle;
  if (!allowShuffle) shuffleMode = false;
  applyShuffleStationList();
  resetShuffleState();
  btnShuffle.classList.toggle("active", shuffleMode);
  inheritedRefererCache = inheritedReferer;
  playerSectionTitle = languageTitle;
  moviePartMode = false;
  moviePartLoadToken++;
  const crossSeasonData = buildCrossSeasonQueue(
    languageTitle,
    inheritedReferer,
  );
  crossSeasonQueue = crossSeasonData.queue;
  crossSeasonSeasons = crossSeasonData.seasons;
  crossSeasonIndex = crossSeasonQueue.findIndex(
    (item) => item.stations === stations && item.localIndex === index,
  );
  currentSeasonTitle = navHistory[navHistory.length - 1]?.title || "";
  if (crossSeasonIndex >= 0) {
    currentSeasonTitle =
      crossSeasonQueue[crossSeasonIndex].seasonTitle || currentSeasonTitle;
  }
  epPanelSeasonFilter =
    currentSeasonTitle || crossSeasonSeasons[0]?.title || "";

  // Multi-part movie (franchise): เปิดโหมด ภาค tabs + same-track cross-part queue
  // ทำเฉพาะเมื่อ series builder ไม่เจออะไร (crossSeasonSeasons ว่าง) และ stations เป็น track เสียง
  const movieParts =
    crossSeasonSeasons.length === 0 &&
    stations.some((s) => TRACK_LABEL_RE.test(s.name))
      ? detectMovieParts()
      : null;
  if (movieParts) {
    moviePartMode = true;
    const curPart = movieParts.find(
      (g) =>
        (g.url && normalizeKey(g.url) === normalizeKey(lastFetchUrl)) ||
        normalizeKey(g.name) === normalizeKey(playerSectionTitle),
    );
    const curBadge = curPart?.badge || curPart?.name || playerSectionTitle;
    const curPartTitle = curPart?.name || playerSectionTitle;
    const trackName = stations[index]?.name || "";
    crossSeasonSeasons = [
      {
        title: curBadge,
        partTitle: curPartTitle,
        stations,
        referer: inheritedReferer,
        image: curPart?.image,
      },
    ];
    currentSeasonTitle = curBadge;
    epPanelSeasonFilter = curBadge;
    rebuildMoviePartQueue(trackName);

    const token = moviePartLoadToken;
    buildMoviePartData(inheritedReferer, movieParts, stations).then(
      ({ seasons }) => {
        if (token !== moviePartLoadToken) return; // ปิด player / เปลี่ยนเรื่องไปแล้ว
        if (playerOverlay.classList.contains("hidden")) return;
        if (seasons.length < 2) return;
        crossSeasonSeasons = seasons;
        rebuildMoviePartQueue(moviePartQueueTrack);
        btnPrevEp.disabled = !resolveAdjacentEpisode(-1);
        btnNextEp.disabled = !resolveAdjacentEpisode(1);
        if (!epPanel.classList.contains("hidden")) {
          epPanelTitle.textContent = getEpPanelLabel();
          renderEpPanel();
        }
      },
    );
  }

  playerOverlay.classList.remove("hidden");
  document.body.style.overflow = "hidden";
  updateVolumeUI();
  showPlayerUI();
  hidePlayerNotice();

  playEpisode(stations[index] ? currentIndex : -1, inheritedReferer);
  queueFocusRefresh();
}

function showPlayerNotice(message, ms = 7000) {
  if (!playerNotice) return;
  clearTimeout(playerNoticeTimer);
  playerNotice.textContent = message;
  playerNotice.classList.remove("hidden");
  if (ms > 0) {
    playerNoticeTimer = setTimeout(() => {
      playerNotice.classList.add("hidden");
    }, ms);
  }
}

function hidePlayerNotice() {
  if (!playerNotice) return;
  clearTimeout(playerNoticeTimer);
  playerNotice.classList.add("hidden");
}

/**
 * @param {{ keepPosition?: boolean }} [options] keepPosition = ผู้ใช้เลือก track เสียงอื่นของภาคเดียวกัน
 *   (จาก episode panel) → เล่นต่อจากเวลาเดิม: ไฟล์เดียวกันสลับ track ทันที, คนละไฟล์โหลดใหม่ที่เวลาเดิม
 */
function playEpisode(index, inheritedReferer, { keepPosition = false } = {}) {
  const station = currentStations[index];
  if (!station) {
    closePlayer();
    return;
  }

  const prevStation =
    playingStationList === currentStations ? currentStations[currentIndex] : null;
  const isTrackSwitch =
    keepPosition &&
    !playerVideo.ended &&
    !!prevStation &&
    prevStation !== station &&
    TRACK_LABEL_RE.test(String(prevStation.name || "").trim()) &&
    TRACK_LABEL_RE.test(String(station.name || "").trim());
  const resumeAt = isTrackSwitch ? Number(playerVideo.currentTime) || 0 : 0;
  const resumePlaying = !isTrackSwitch || !playerVideo.paused;
  playingStationList = currentStations;
  currentIndex = index;
  recordShufflePlay(station);
  const referer = station.referer ?? inheritedReferer ?? null;
  inheritedRefererCache = referer;
  const url = station.url;
  const matchedQueueIdx = crossSeasonQueue.findIndex(
    (item) => item.stations === currentStations && item.localIndex === index,
  );
  if (matchedQueueIdx >= 0) {
    crossSeasonIndex = matchedQueueIdx;
    const matchedItem = crossSeasonQueue[matchedQueueIdx];
    currentSeasonTitle = matchedItem.seasonTitle || currentSeasonTitle;
    epPanelSeasonFilter = currentSeasonTitle || epPanelSeasonFilter;
    // Movie: main title ต้องเป็นชื่อเต็มของภาคที่กำลังเล่น (ไม่ใช่ badge)
    if (moviePartMode)
      playerSectionTitle = matchedItem.partTitle || playerSectionTitle;
  }

  const episodeTitle = station.name || `ตอนที่ ${index + 1}`;

  // Movie/Anime-Movie: station name เป็นชื่อ track type (พากย์ไทย/ซับไทย) → สลับให้ part title เป็น main, track เป็น sub
  const isTrackLabel =
    /^(พากย์ไทย|ซับไทย|บรรยายไทย|พากย์.+|ซับ.+|Thai|English|Japanese|Sub\s?Thai|Thai\s?Dub|Dub|Sub)$/i.test(
      episodeTitle,
    );
  // AV: แสดงชื่อ + นักแสดง เหมือน card
  const actresses = station.meta?.actresses;
  const actressSub = Array.isArray(actresses)
    ? actresses.join(", ")
    : typeof actresses === "string"
      ? actresses
      : "";
  let displayMain, displaySub;
  if (actressSub) {
    // AV mode: name = "ABF-114", sub = "Suzumori Remu"
    displayMain = episodeTitle;
    displaySub = actressSub;
  } else if (isTrackLabel && playerSectionTitle) {
    displayMain = playerSectionTitle;
    displaySub = episodeTitle;
  } else {
    displayMain = episodeTitle;
    displaySub = currentSeasonTitle;
  }
  const titleBadge =
    isAvMode && station.badge
      ? `<span class="player-title-badge">${esc(station.badge)}</span>`
      : "";
  playerTitle.innerHTML = `<span class="player-title-row"><span class="player-title-main">${esc(displayMain)}</span>${titleBadge}</span>${displaySub ? `<span class="player-title-sub">${esc(displaySub)}</span>` : ""}`;
  btnPrevEp.disabled = !resolveAdjacentEpisode(-1);
  btnNextEp.disabled = !resolveAdjacentEpisode(1);
  btnEpisodes.innerHTML = `${EPISODES_ICON}<span>${index + 1}/${currentStations.length}</span>`;
  if (!epPanel.classList.contains("hidden")) renderEpPanel();

  cancelUpnext();
  stopHoldSpeed();
  if (!isTrackSwitch) {
    resetProgress();
    showPlayerLoading(true);
  }
  hidePlayerNotice();
  loadSeekPreview();

  // ถ้ากำลัง AirPlay/Cast อยู่ ต้องข้าม HLS.js → ใช้ native source ต่อเนื่อง
  // เพื่อไม่ให้ blob: URL (MSE) ไป kill cast session — ไม่งั้นจอทีวีจะกระพริบ
  // แล้วภาพหาย (เพราะ cast receiver serialize blob ข้ามเครือข่ายไม่ได้)
  // ─── Hybrid resolver: ถ้า station.resolver ระบุ → resolve ep URL → fresh stream URL ก่อนเล่น
  //     (สำหรับเว็บที่ stream URL มี HMAC signature หมดอายุเร็ว เช่น anifume)
  const epochAtPlay = ++playEpisodeEpoch;
  startSkipSegments(station);
  const playerOpts = {
    forceNative: isCurrentlyCasting(),
    trackMode: getStationTrackMode(station),
  };
  const startStream = (streamUrl) => {
    if (isTrackSwitch) {
      if (
        mediaKeyOf(streamUrl) === currentMediaKey &&
        switchTracksInPlace(playerOpts.trackMode)
      )
        return;
      resetProgress();
      showPlayerLoading(true);
      playerOpts.startTime = resumeAt;
      playerOpts.autoplay = resumePlaying;
    }
    setupVideoSource(streamUrl, referer, playerOpts);
  };
  if (station.resolver) {
    resolveStreamUrl(station)
      .then((resolvedUrl) => {
        if (epochAtPlay !== playEpisodeEpoch) return; // user changed ep — abort
        startStream(resolvedUrl);
      })
      .catch((err) => {
        if (epochAtPlay !== playEpisodeEpoch) return;
        console.error("[player] resolver error:", err);
        hidePlayerLoading();
        showPlayerNotice(`โหลดสตรีมไม่สำเร็จ: ${err.message || err}`);
      });
  } else {
    startStream(url);
  }

  playerVideo.onended = () => scheduleNext();
}

/** true ถ้า video element กำลัง cast อยู่ (Safari AirPlay หรือ W3C Remote Playback) */
function isCurrentlyCasting() {
  // Safari / WebKit AirPlay
  if ("webkitCurrentPlaybackTargetIsWireless" in playerVideo) {
    if (playerVideo.webkitCurrentPlaybackTargetIsWireless) return true;
  }
  // Chrome / W3C Remote Playback API
  if (playerVideo.remote && typeof playerVideo.remote.state === "string") {
    const s = playerVideo.remote.state;
    if (s === "connected" || s === "connecting") return true;
  }
  return false;
}

/**
 * Set up the <video> element to play `url`, using HLS.js (MSE) by default.
 * ใช้ `forceNative: true` ตอนต้องการใช้ native HLS (เช่น AirPlay/Cast) เพราะ
 * MSE-based playback (blob: URL) ส่งผ่านไปที่ cast target ไม่ได้
 * → audio streams แต่ภาพค้างดำ
 *
 * options:
 *   forceNative  — บังคับใช้ native source แทน HLS.js
 *   startTime    — วินาที สำหรับ seek หลัง metadata โหลดเสร็จ (0 = เริ่มต้น)
 *   autoplay     — true = เรียก play() หลัง source พร้อม (default true)
 */
/**
 * true ถ้า URL เป็น HLS stream ที่วิ่งผ่าน hls-proxy (หมวด AV)
 * native AVPlayer บน iOS ค้างตอน seek ยาวกับ stream พวกนี้ (byte-range probe) →
 * ต้องใช้ hls.js แทน ถ้า browser รองรับ MSE/ManagedMediaSource
 */
function isProxiedHlsStream(url) {
  return /\/api\/hls-proxy\?/i.test(String(url || ""));
}

function setupVideoSource(
  url,
  referer,
  {
    forceNative = false,
    startTime = 0,
    autoplay = true,
    trackMode = null,
  } = {},
) {
  activeTrackMode = trackMode;
  currentMediaKey = mediaKeyOf(url);
  url = toLocalHlsProxy(url);
  const isHlsUrl = /\.m3u8($|\?)/i.test(String(url || ""));
  const isDirectMediaUrl =
    /\.(mp4|webm|ogg|mov|m4v|avi|mp3|aac|wav)($|\?)/i.test(String(url || ""));
  const hasHlsRuntime = typeof Hls !== "undefined";
  let hlsJsSupported = false;
  if (hasHlsRuntime) {
    try {
      hlsJsSupported = Hls.isSupported();
    } catch (_) {
      hlsJsSupported = false;
    }
  }
  // Safari WebKit (iOS + macOS) มี native HLS + native AirPlay ที่เสถียรมาก →
  // ต้องใช้ native source เสมอ ไม่แตะ HLS.js/MSE/blob: URL เลย มิฉะนั้น AirPlay
  // session จะพังตอนเปลี่ยนตอน/เปลี่ยนเรื่อง (blob URL serialize ไป Apple TV ไม่ได้)
  // Detect ผ่าน webkitShowPlaybackTargetPicker — มีเฉพาะใน WebKit ที่รองรับ AirPlay
  // (เชื่อถือได้กว่า canPlayType ที่ Chrome 146+ return "maybe" ทั้งที่เล่น HLS ไม่ได้)
  const isSafariWebKit =
    typeof playerVideo.webkitShowPlaybackTargetPicker === "function";
  // ใช้ Hls.isSupported() เป็น gate หลักแทน canPlayType
  // เหตุผล: Chrome 146+ บน desktop เริ่ม return "maybe" สำหรับ application/vnd.apple.mpegurl
  // ทั้งที่จริงๆ เล่น HLS native ไม่ได้ → canPlayType ไม่น่าเชื่อถืออีกต่อไป
  // HLS.js ทำงานได้ดีในทุก browser ที่มี MSE ยกเว้น Safari (ต้อง native เพื่อ AirPlay)
  // จะ fallback ไป native ก็ต่อเมื่อ: Safari, HLS.js ไม่ทำงาน, หรือ forceNative = true
  // AV/proxied HLS: native AVPlayer (iOS) ค้างตอน seek ยาวเพราะ byte-range probe →
  // บน Safari บังคับใช้ hls.js เฉพาะ stream ที่ผ่าน hls-proxy (ต้องมี MSE/
  // ManagedMediaSource — iOS 17.1+). content อื่นยังใช้ native เพื่อ AirPlay ที่เสถียร
  const useHlsOnSafari =
    isSafariWebKit && hlsJsSupported && isProxiedHlsStream(url);
  const shouldTryHls =
    !forceNative &&
    hlsJsSupported &&
    (isHlsUrl || !isDirectMediaUrl) &&
    (!isSafariWebKit || useHlsOnSafari);

  if (shouldTryHls) {
    // HLS.js path: ต้อง destroy instance เดิมก่อนสร้างใหม่ เพื่อไม่ให้ attach ซ้อน
    hlsRuntimeMissing = false;
    destroyHls();
    let networkRetries = 0;
    let mediaRetries = 0;
    let failedUntil = -1;
    hls = new Hls({
      capLevelToPlayerSize: false,
      backBufferLength: 30,
      // 60s ทนช่วง CDN ตอบช้า (เช่น akuma-cdn ไม่ cache ที่ edge ความเร็วแกว่ง)
      // เพดาน memory จริงยังคุมด้วย maxBufferSize 60MB เท่าเดิม — ปลอดภัยกับทีวีเก่า
      maxBufferLength: 60,
      maxMaxBufferLength: 120,
      maxBufferSize: 60 * 1000 * 1000,
      xhrSetup: referer
        ? (xhr) => {
            try {
              xhr.setRequestHeader("Referer", referer);
            } catch (_) {}
          }
        : undefined,
    });
    hls.loadSource(url);
    hls.attachMedia(playerVideo);
    hls.on(Hls.Events.FRAG_BUFFERED, (_event, data) => {
      if (
        failedUntil < 0 ||
        data?.frag?.type !== "main" ||
        data.frag.start < failedUntil ||
        Number(playerVideo.currentTime) < failedUntil
      )
        return;
      networkRetries = 0;
      mediaRetries = 0;
      failedUntil = -1;
    });
    hls.on(Hls.Events.FRAG_BUFFERED, (_event, data) => {
      if (data?.frag?.type !== "main") return;
      const wanted = pickPreferredQualityLevel();
      if (wanted >= 0 && data.frag.level === wanted) {
        qualityRelocks = 0;
      } else if (
        wanted >= 0 &&
        hls.autoLevelEnabled &&
        qualityRelocks < QUALITY_RELOCK_LIMIT &&
        hls.levels[wanted]?.details &&
        bufferedAheadSeconds() >= QUALITY_RELOCK_MIN_BUFFER
      ) {
        qualityRelocks += 1;
        hls.loadLevel = wanted;
      }
      updateQualityLabel();
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, updateQualityLabel);
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () =>
      applyHlsAudioPref(activeTrackMode),
    );
    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () =>
      applyHlsSubtitlePref(activeTrackMode),
    );
    hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, () =>
      applyHlsSubtitlePref(activeTrackMode),
    );
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      qualityRelocks = 0;
      if (hls?.levels?.length > 0) {
        const preferred = pickPreferredQualityLevel();
        if (preferred >= 0) {
          hls.startLevel = preferred;
          hls.loadLevel = preferred;
        } else {
          hls.startLevel = hls.levels.length - 1;
          hls.currentLevel = -1;
        }
      }
      applyHlsAudioPref(activeTrackMode);
      applyHlsSubtitlePref(activeTrackMode);
      setupQualityUI();
      if (startTime > 0) {
        try {
          playerVideo.currentTime = startTime;
        } catch (_) {}
      }
      if (!autoplay) return;
      playerVideo.play().catch((err) => {
        if (err.name !== "AbortError")
          console.error("[player] play() rejected:", err);
        if (err.name === "NotSupportedError") {
          showPlayerNotice(
            "เล่นวิดีโอไม่ได้: codec ของสตรีมไม่รองรับ (play/NotSupportedError)",
          );
        }
      });
    });
    hls.on(Hls.Events.ERROR, (_event, data) => {
      // Log every error, fatal or not, for diagnostics
      console.warn("[HLS error]", {
        fatal: data?.fatal,
        type: data?.type,
        details: data?.details,
        reason: data?.reason,
        url: data?.url || data?.frag?.url || data?.context?.url,
        responseCode: data?.response?.code,
        responseText: data?.response?.text,
        err: data?.err?.message || data?.err,
      });
      if (!data?.fatal) return;

      const details = String(data?.details || "");
      const failedFrag = data?.frag;
      failedUntil = Math.max(
        failedUntil,
        failedFrag
          ? failedFrag.start + failedFrag.duration
          : (Number(playerVideo.currentTime) || 0) +
              (hls.levels?.[hls.currentLevel]?.details?.targetduration || 10),
      );
      const statusCode = Number(data?.response?.code || 0);
      const errLine = statusCode
        ? `HTTP ${statusCode}`
        : data?.err?.message || data?.reason || "network/codec";

      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        if (networkRetries < 1 && details !== "manifestLoadError") {
          networkRetries += 1;
          hls.startLoad();
          return;
        }
        // Fallback: ถ้า HLS.js โหลดไม่ได้ (เช่น CORS block) ลอง native HLS แทน
        // จะใช้ได้ใน browser ที่รองรับ native HLS (Safari, บาง Chrome)
        if (
          isHlsUrl &&
          playerVideo.canPlayType("application/vnd.apple.mpegurl")
        ) {
          console.warn(
            "[HLS fallback] HLS.js network error → trying native HLS",
          );
          destroyHls();
          playerVideo.src = url;
          bindNativeTrackPref(activeTrackMode);
          playerVideo.load();
          if (startTime > 0) {
            playerVideo.addEventListener(
              "loadedmetadata",
              () => {
                try {
                  playerVideo.currentTime = startTime;
                } catch (_) {}
              },
              { once: true },
            );
          }
          if (autoplay) playerVideo.play().catch(() => {});
          return;
        }
        destroyHls();
        showPlayerNotice(`โหลดสตรีมไม่สำเร็จ: ${details} (${errLine})`, 10000);
        return;
      }
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        if (mediaRetries < 1) {
          mediaRetries += 1;
          try {
            hls.recoverMediaError();
          } catch (_) {}
          return;
        }
        destroyHls();
        showPlayerNotice(`เล่นสตรีมไม่สำเร็จ (Media): ${details}`, 10000);
        return;
      }
      destroyHls();
      showPlayerNotice(
        `เล่นสตรีมไม่สำเร็จ: ${data?.type || "UNKNOWN"} / ${details}`,
        10000,
      );
    });
  } else {
    if (!forceNative) {
      if (isHlsUrl && !hasHlsRuntime) {
        console.warn(
          "HLS runtime is missing. Falling back to native video playback.",
        );
        // เบราว์เซอร์ที่ไม่ใช่ Safari เล่น .m3u8 เองไม่ได้ → native จะ error เป็น
        // MediaError 4 ("รูปแบบไม่รองรับ") ซึ่งชวนเข้าใจผิดว่าไฟล์เสีย
        // จึงบอกสาเหตุจริงไว้ก่อน (มักเกิดจาก extension/adblock บล็อกสคริปต์)
        if (!isSafariWebKit) {
          hlsRuntimeMissing = true;
          showPlayerNotice(
            "โหลดตัวเล่น HLS ไม่ได้ — ลองปิด extension (ตัวบล็อกโฆษณา/โหลดวิดีโอ) หรือเช็คการเชื่อมต่อ แล้วรีเฟรช",
            12000,
          );
        }
      } else if (isHlsUrl && hasHlsRuntime && !Hls.isSupported()) {
        console.warn(
          "HLS.js is loaded but Media Source Extensions are not supported in this browser.",
        );
      }
    }
    // Native path: ตั้ง src ใหม่ก่อน แล้วค่อย destroy HLS.js
    // เหตุผล: ถ้า destroy ก่อน hls.destroy() จะ clear blob URL → video.src ว่างชั่วคราว
    // → ตัด AirPlay session (ทำให้จอทีวีกระพริบและหายไป). การตั้ง src ใหม่ก่อน
    // ทำให้ video element transition จาก blob URL เก่าไป native URL ตรงๆ โดย
    // cast receiver รับ source ใหม่ได้ต่อเนื่อง (hls.destroy() หลังจากนั้นจะไม่แตะ
    // src เพราะเช็คว่า media.src !== internal mediaSrc แล้ว จึงข้ามไป)
    playerVideo.src = url;
    destroyHls();
    bindNativeTrackPref(activeTrackMode);
    const onReady = () => {
      if (startTime > 0) {
        try {
          playerVideo.currentTime = startTime;
        } catch (_) {}
      }
      if (!autoplay) return;
      playerVideo.play().catch((err) => {
        if (err.name !== "AbortError") console.error(err);
        if (err.name === "NotSupportedError" && !forceNative) {
          showPlayerNotice(
            "เล่นวิดีโอไม่ได้: รูปแบบสตรีมไม่รองรับ (NotSupportedError)",
          );
        }
      });
    };
    if (startTime > 0) {
      playerVideo.addEventListener("loadedmetadata", onReady, { once: true });
    } else {
      onReady();
    }
  }
}

function seekBySeconds(delta) {
  const duration = Number(playerVideo.duration);
  const current = Number(playerVideo.currentTime) || 0;
  if (Number.isFinite(duration) && duration > 0) {
    playerVideo.currentTime = Math.min(duration, Math.max(0, current + delta));
    return;
  }
  playerVideo.currentTime = Math.max(0, current + delta);
}

function handlePlayerKeyboardShortcuts(e) {
  const key = eventKey(e);

  // คีย์บอร์ด: Ctrl+ซ้าย/ขวา = ตอนก่อนหน้า/ถัดไป
  if (e.ctrlKey && (key === "ArrowRight" || key === "ArrowLeft")) {
    const target = resolveAdjacentEpisode(key === "ArrowRight" ? 1 : -1);
    if (!target) return true;
    if (target.type === "local")
      playEpisode(target.index, inheritedRefererCache);
    else playEpisodeFromQueue(target.queueIndex);
    return true;
  }

  if (!ARROW_KEYS.has(key)) return false;

  /** โฟกัสที่ seekbar → ซ้าย/ขวา seek ±5 วิ แล้วซ่อน control เหลือแค่ seekbar (ขึ้น/ลงยังปลุก control) */
  if (
    document.activeElement === playerSeek &&
    (key === "ArrowLeft" || key === "ArrowRight")
  ) {
    seekBySeconds(key === "ArrowLeft" ? -5 : 5);
    showSeekOnlyUI();
    return true;
  }

  // ปุ่มควบคุมซ่อนอยู่ (auto-hide) → กดทิศทางครั้งแรกแค่ปลุก UI + วางโฟกัสตั้งต้น
  if (!playerOverlay.classList.contains("show-ui")) {
    showPlayerUI();
    focusTVElement(
      isTVFocusable(document.activeElement) ? document.activeElement : btnPlayPause,
    );
    return true;
  }

  // ทิศทางอื่น → คง UI ไว้ แล้วให้ spatial nav (moveTVFocus) ย้ายโฟกัสตามปกติ
  showPlayerUI();
  return false;
}

/* ===== Player Controls ===== */
function togglePlayPause() {
  if (playerVideo.paused) playerVideo.play().catch(() => {});
  else playerVideo.pause();
}

/** ระยะเลื่อนของปุ่ม ⏪/⏩ — AV 5 วินาที หมวดอื่น 10 วินาที */
function seekStepSeconds() {
  return isAvMode ? 5 : 10;
}

/** อัปเดตข้อความปุ่ม ⏪/⏩ ให้ตรงกับระยะเลื่อนของหมวดที่เปิดอยู่ */
function updateSeekButtonTitles() {
  const step = seekStepSeconds();
  btnRewind.title = `ย้อน ${step} วินาที`;
  btnForward.title = `ข้าม ${step} วินาที`;
}

function rewind10() {
  playerVideo.currentTime = Math.max(0, playerVideo.currentTime - seekStepSeconds());
}
function forward10() {
  if (playerVideo.duration)
    playerVideo.currentTime = Math.min(
      playerVideo.duration,
      playerVideo.currentTime + seekStepSeconds(),
    );
}

btnPlayPause.addEventListener("click", togglePlayPause);
btnRewind.addEventListener("click", rewind10);
btnForward.addEventListener("click", forward10);
btnPrevEp.addEventListener("click", () => {
  const target = resolveAdjacentEpisode(-1);
  if (!target) return;
  if (target.type === "local") playEpisode(target.index, inheritedRefererCache);
  else playEpisodeFromQueue(target.queueIndex);
});
btnNextEp.addEventListener("click", () => {
  const target = resolveAdjacentEpisode(1);
  if (!target) return;
  if (target.type === "local") playEpisode(target.index, inheritedRefererCache);
  else playEpisodeFromQueue(target.queueIndex);
});

btnShuffle.addEventListener("click", () => {
  shuffleMode = !shuffleMode;
  btnShuffle.classList.toggle("active", shuffleMode);
  applyShuffleStationList();
  resetShuffleState();
  if (!upnextToast.classList.contains("hidden")) {
    cancelUpnext();
    if (resolveAdjacentEpisode(1)) scheduleNext();
  }
  btnPrevEp.disabled = !resolveAdjacentEpisode(-1);
  btnEpisodes.innerHTML = `${EPISODES_ICON}<span>${currentIndex + 1}/${currentStations.length}</span>`;
  if (!epPanel.classList.contains("hidden")) renderEpPanel();
  showPlayerNotice(shuffleMode ? "สุ่มเล่น: เปิด" : "สุ่มเล่น: ปิด", 2000);
  // Update next button state (shuffle always has a next)
  if (shuffleMode && currentStations.length > 1) btnNextEp.disabled = false;
  else btnNextEp.disabled = !resolveAdjacentEpisode(1);
});

/** play/pause ที่เกิดจาก swipe scrub (อยู่ในโหมด seekbar อย่างเดียว) ไม่ต้องปลุก control เต็มชุด */
playerVideo.addEventListener("play", () => {
  btnPlayPause.innerHTML = PLAYER_ICON_PAUSE;
  if (!playerOverlay.classList.contains("seek-only")) showPlayerUI();
});
playerVideo.addEventListener("pause", () => {
  btnPlayPause.innerHTML = PLAYER_ICON_PLAY;
  if (!playerOverlay.classList.contains("seek-only")) showPlayerUI();
});
playerVideo.addEventListener("error", () => {
  const mediaErr = playerVideo.error;
  if (!mediaErr) {
    showPlayerNotice("เล่นวิดีโอไม่สำเร็จ");
    return;
  }
  const codeMap = {
    1: "การเล่นถูกยกเลิก",
    2: "เกิดปัญหาเครือข่ายขณะโหลดวิดีโอ",
    3: "ข้อมูลวิดีโอเสียหายหรืออ่านไม่ได้",
    4: "ไม่พบวิดีโอหรือรูปแบบไม่รองรับ",
  };
  // ไม่มี HLS runtime → native ย่อมล้มเป็น code 4 อยู่แล้ว ข้อความสาเหตุจริง
  // ถูกแสดงไปก่อนหน้าแล้ว อย่าทับด้วย "รูปแบบไม่รองรับ" ที่ทำให้เข้าใจผิด
  if (hlsRuntimeMissing && mediaErr.code === 4) return;
  const label = codeMap[mediaErr.code] || "เล่นวิดีโอไม่สำเร็จ";
  showPlayerNotice(label);
});

// ระหว่างลาก seek bar จะ "scrub" — อัปเดตแค่หน้าตา ไม่แตะ currentTime
// เพราะสตรีมเป็น HLS.js/MSE การเซ็ต currentTime รัวๆ = flush buffer + ยกเลิก
// fragment ซ้ำจนวิ่งตามไม่ทันแล้วค้าง → commit seek ครั้งเดียวตอนปล่อยนิ้ว (change)
let isScrubbing = false;

/** วาดตำแหน่ง+พื้นหลังแถบ seek และข้อความเวลา ตาม percent ที่กำหนด */
function renderSeekBar(pct, currentSec) {
  playerSeek.value = pct;
  playerSeek.style.background = `linear-gradient(to right, var(--accent) ${pct}%, rgba(255,255,255,.3) ${pct}%)`;
  playerTime.textContent = `${formatTime(currentSec)} / ${formatTime(playerVideo.duration)}`;
}

playerVideo.addEventListener("timeupdate", () => {
  updateSkipSegment();
  if (!playerVideo.duration || isScrubbing) return;
  const pct = (playerVideo.currentTime / playerVideo.duration) * 100;
  renderSeekBar(pct, playerVideo.currentTime);
});

playerSeek.addEventListener("input", () => {
  if (!playerVideo.duration) return;
  isScrubbing = true;
  const pct = Number(playerSeek.value);
  renderSeekBar(pct, (pct / 100) * playerVideo.duration);
});

playerSeek.addEventListener("change", () => {
  if (!playerVideo.duration) {
    isScrubbing = false;
    return;
  }
  playerVideo.currentTime = (Number(playerSeek.value) / 100) * playerVideo.duration;
  isScrubbing = false;
});

// ===== Seek Preview (VTT sprite thumbnails — AV only) =====
let seekPreviewCues = null; // [{start, end, url, x, y, w, h}] หรือ null
let seekPreviewSpriteUrl = ""; // URL ของ sprite image
let seekPreviewLoading = false;

/** แปลง VTT timestamp "HH:MM:SS.mmm" เป็น seconds */
function parseVttTime(str) {
  const parts = str.split(":");
  if (parts.length === 3)
    return +parts[0] * 3600 + +parts[1] * 60 + parseFloat(parts[2]);
  if (parts.length === 2) return +parts[0] * 60 + parseFloat(parts[1]);
  return parseFloat(str);
}

/** Parse VTT text → array of cues with sprite coordinates (resolveImg: path ใน VTT → URL ที่โหลดได้) */
function parseVttThumbnails(vttText, resolveImg) {
  const cues = [];
  // Split by double-newline (cue blocks)
  const blocks = vttText.replace(/\r\n/g, "\n").split(/\n\n+/);
  for (const block of blocks) {
    const lines = block.trim().split("\n");
    // Find timestamp line: "00:00:00.000 --> 00:05:00.000"
    const tsLine = lines.find((l) => l.includes("-->"));
    if (!tsLine) continue;
    const [startStr, endStr] = tsLine.split("-->").map((s) => s.trim());
    const start = parseVttTime(startStr);
    const end = parseVttTime(endStr);
    // Find image line: "preview.jpg#xywh=0,0,160,90" or full URL
    const imgLine = lines.find(
      (l) => l.includes("#xywh=") || /\.(jpg|jpeg|png|webp)/i.test(l),
    );
    if (!imgLine) continue;
    const [imgPath, fragment] = imgLine.trim().split("#xywh=");
    const url = resolveImg(imgPath);
    let x = 0,
      y = 0,
      w = 160,
      h = 90;
    if (fragment) {
      const coords = fragment.split(",").map(Number);
      if (coords.length >= 4) {
        x = coords[0];
        y = coords[1];
        w = coords[2];
        h = coords[3];
      }
    }
    cues.push({ start, end, url, x, y, w, h });
  }
  return cues;
}

/**
 * Derive preview VTT/sprite URLs จาก stream URL — preview.vtt / preview.jpg อยู่ folder เดียวกับ video.m3u8
 * stream ที่ห่อ hls-proxy (?url=...&referer=...) → ห่อไฟล์ preview ผ่าน proxy เดิมด้วย เพราะ CDN เช็ค Referer
 */
function getPreviewUrls(streamUrl) {
  if (!streamUrl) return null;
  streamUrl = toLocalHlsProxy(streamUrl);
  let raw = streamUrl;
  let wrap = (u) => u;
  try {
    const outer = new URL(streamUrl);
    const inner = outer.searchParams.get("url");
    if (inner) {
      raw = inner;
      wrap = (u) => {
        const w = new URL(outer.href);
        w.searchParams.set("url", u);
        return w.href;
      };
    }
  } catch {
    return null;
  }
  const match = raw.match(/^(https?:\/\/.+\/)video\.m3u8(?:[?#]|$)/);
  if (!match) return null;
  const base = match[1];
  const resolve = (path) => wrap(/^https?:/i.test(path) ? path : base + path);
  return { vtt: resolve("preview.vtt"), sprite: resolve("preview.jpg"), resolve };
}

/** โหลด VTT ของ episode ปัจจุบัน (AV เท่านั้น) */
function loadSeekPreview() {
  seekPreviewCues = null;
  seekPreviewSpriteUrl = "";
  if (!isAvMode) return;
  const station = currentStations?.[currentIndex];
  if (!station) return;
  const urls = getPreviewUrls(station.url);
  if (!urls) return;

  seekPreviewLoading = true;
  fetch(urls.vtt)
    .then((r) => {
      if (!r.ok) throw new Error(r.status);
      return r.text();
    })
    .then((text) => {
      seekPreviewCues = parseVttThumbnails(text, urls.resolve);
      seekPreviewSpriteUrl = urls.sprite;
      // Preload sprite image
      if (seekPreviewCues.length > 0) {
        const img = new Image();
        img.src = seekPreviewSpriteUrl;
      }
    })
    .catch(() => {
      /* no preview available — fail silently */
    })
    .finally(() => {
      seekPreviewLoading = false;
    });
}

/** หา cue ที่ตรงกับ time */
function findPreviewCue(time) {
  if (!seekPreviewCues) return null;
  return seekPreviewCues.find((c) => time >= c.start && time < c.end) || null;
}

const progressRow = document.getElementById("player-progress-row");

/** แสดงภาพตัวอย่างของเวลา time เหนือตำแหน่งนั้นบน seekbar (ใช้ทั้ง hover เมาส์ และ swipe scrub) */
function showSeekPreviewAt(time) {
  if (!playerVideo.duration || !seekPreviewCues || seekPreviewCues.length === 0)
    return;
  const cue = findPreviewCue(time);
  if (!cue) {
    seekPreview.classList.add("hidden");
    return;
  }

  // Position tooltip
  const previewW = 160;
  const rect = playerSeek.getBoundingClientRect();
  const rowRect = progressRow.getBoundingClientRect();
  let left =
    rect.left + (time / playerVideo.duration) * rect.width - rowRect.left;
  left = Math.max(
    previewW / 2 + 4,
    Math.min(left, rowRect.width - previewW / 2 - 4),
  );
  seekPreview.style.left = left + "px";
  seekPreviewTime.textContent = formatTime(time);

  // Show sprite tile at native pixel coordinates
  seekPreviewThumb.style.width = cue.w + "px";
  seekPreviewThumb.style.height = cue.h + "px";
  seekPreviewThumb.style.backgroundImage = `url(${cue.url})`;
  seekPreviewThumb.style.backgroundPosition = `-${cue.x}px -${cue.y}px`;

  seekPreview.classList.remove("hidden");
}

progressRow.addEventListener("mousemove", (e) => {
  if (!playerVideo.duration) return;
  const rect = playerSeek.getBoundingClientRect();
  const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
  showSeekPreviewAt((x / rect.width) * playerVideo.duration);
});

progressRow.addEventListener("mouseleave", () => {
  seekPreview.classList.add("hidden");
});

// Episode picker
const TRACK_LABEL_RE =
  /^(พากย์ไทย|ซับไทย|บรรยายไทย|พากย์.+|ซับ.+|Thai|English|Japanese|Sub\s?Thai|Thai\s?Dub|Dub|Sub)$/i;

function getEpPanelLabel() {
  if (isAvMode) return "เลือกเรื่อง";
  // Multi-part movie: แท็บภาค + track
  if (moviePartMode && crossSeasonSeasons.length > 1) return "เลือกภาค";
  // Movie: stations are track labels (พากย์ไทย/ซับไทย)
  const hasTrackLabels = currentStations?.some((s) =>
    TRACK_LABEL_RE.test(s.name),
  );
  if (hasTrackLabels) return "เลือกแทร็กเสียง";
  return "เลือกตอน";
}

btnEpisodes.addEventListener("click", (e) => {
  e.stopPropagation();
  const isOpen = !epPanel.classList.contains("hidden");
  if (isOpen) {
    epPanel.classList.add("hidden");
    btnEpisodes.focus({ preventScroll: true });
    return;
  }
  epPanelTitle.textContent = getEpPanelLabel();
  renderEpPanel();
  epPanel.classList.remove("hidden");
  showPlayerUI();
  queueFocusRefresh();
});

/* ===== Quality selector (HLS levels) ===== */

/**
 * ตัวเลือกความละเอียดจาก hls.levels — รวม level ที่สูงเท่ากันเหลือตัว bitrate สูงสุด
 * เรียงสูง → ต่ำ, level ที่ไม่มี height (เช่น audio-only) ไม่นับ
 * @returns {{idx:number, height:number, bitrate:number}[]}
 */
function getQualityOptions() {
  if (!hls?.levels?.length) return [];
  const byHeight = new Map();
  hls.levels.forEach((lv, idx) => {
    const height = Number(lv?.height) || 0;
    if (!height) return;
    const prev = byHeight.get(height);
    if (!prev || (lv.bitrate || 0) > prev.bitrate)
      byHeight.set(height, { idx, height, bitrate: lv.bitrate || 0 });
  });
  return [...byHeight.values()].sort((a, b) => b.height - a.height);
}

/**
 * quality ที่ผู้ใช้เลือกไว้ (จำตลอด session ทุกหมวด ไม่บันทึกลงเครื่อง)
 * null = ยังไม่เลือก → lock ระดับสูงสุด, -1 = อัตโนมัติ (ABR), > 0 = ความสูงที่เลือก (px)
 * @type {number|null}
 */
let preferredQualityHeight = null;

/**
 * hls.js ปลด lock เป็น Auto เองเมื่อโหลด level ที่ lock ไว้ไม่ได้ → พอ segment ระดับอื่นโหลดสำเร็จ จะ lock คืน
 * ยอมแพ้ (ปล่อย Auto ทั้ง source) เมื่อ lock คืนครบจำนวนนี้โดยไม่มี segment ของระดับที่ต้องการโหลดสำเร็จเลย
 */
const QUALITY_RELOCK_LIMIT = 3;

/**
 * lock คืนเฉพาะตอนมีภาพโหลดไว้ล่วงหน้าอย่างน้อยเท่านี้ (วินาที) — ระดับที่ lock คืนค้าง/ตอบช้า ภาพยังเล่นจาก buffer ได้
 * และกระจายการลองออกไป ไม่หมดโควตาในช่วงเน็ตสะดุดสั้นๆ
 */
const QUALITY_RELOCK_MIN_BUFFER = 10;

/** จำนวนครั้งที่ lock คืนไปแล้วใน source ปัจจุบัน — นับใหม่เมื่อเปิด source ใหม่ หรือผู้ใช้เลือก quality เอง */
let qualityRelocks = 0;

/** วินาทีของภาพที่โหลดไว้แล้วข้างหน้าตำแหน่งเล่นปัจจุบัน */
function bufferedAheadSeconds() {
  const t = Number(playerVideo.currentTime) || 0;
  const ranges = playerVideo.buffered;
  for (let i = 0; i < ranges.length; i++) {
    if (t >= ranges.start(i) - 0.5 && t <= ranges.end(i)) return ranges.end(i) - t;
  }
  return 0;
}

/**
 * level ที่จะ lock ตอนเปิด stream ใหม่ตาม preferredQualityHeight
 * ความสูงเท่าเดิม → ใช้เลย, ไม่มี → สูงสุดที่ไม่เกินค่าเดิม, ไม่มีอีก → ต่ำสุดที่มี
 * @returns {number} index ใน hls.levels หรือ -1 = ใช้อัตโนมัติ (เลือก Auto ไว้ / มีให้เลือกไม่ถึง 2 ระดับ)
 */
function pickPreferredQualityLevel() {
  const options = getQualityOptions();
  if (options.length < 2 || preferredQualityHeight === -1) return -1;
  if (preferredQualityHeight === null) return options[0].idx;
  const fit = options.find((o) => o.height <= preferredQualityHeight);
  return (fit || options[options.length - 1]).idx;
}

/** ชื่อเรียกตามความสูง (ใช้เป็นบรรทัดรองในเมนู) */
function qualityTierName(height) {
  if (height >= 2160) return "4K";
  if (height >= 1440) return "2K";
  if (height >= 1080) return "Full HD";
  if (height >= 720) return "HD";
  return "SD";
}

/** โชว์ปุ่มเฉพาะสตรีมที่มีความละเอียดให้เลือกจริง (≥ 2 ระดับ) */
function setupQualityUI() {
  const show = getQualityOptions().length >= 2;
  qualityWrap.hidden = !show;
  if (show) updateQualityLabel();
  else closeQualityMenu();
}

/** ซ่อนปุ่ม/เมนู — ตอนเปลี่ยน source หรือปิด player */
function resetQualityUI() {
  closeQualityMenu();
  qualityWrap.hidden = true;
}

/** label บนปุ่ม: ล็อกไว้ = "1080p", อัตโนมัติ = "Auto" + ระดับที่กำลังโหลด */
function updateQualityLabel() {
  if (!hls?.levels?.length || qualityWrap.hidden) return;
  if (hls.manualLevel >= 0 && hls.levels[hls.manualLevel]?.height) {
    qualityLabel.textContent = hls.levels[hls.manualLevel].height + "p";
    return;
  }
  const playing = hls.levels[hls.currentLevel] || hls.levels[hls.loadLevel];
  qualityLabel.textContent = playing?.height ? "Auto · " + playing.height + "p" : "Auto";
}

function buildQualityMenu() {
  const manual = hls.manualLevel >= 0 ? hls.manualLevel : -1;
  const items = [
    { idx: -1, label: "อัตโนมัติ", sub: "ปรับตามความเร็วเน็ต" },
    ...getQualityOptions().map((o) => ({
      idx: o.idx,
      label: o.height + "p",
      sub:
        qualityTierName(o.height) +
        (o.bitrate ? " · " + (o.bitrate / 1e6).toFixed(1) + " Mbps" : ""),
    })),
  ];
  qualityMenuList.innerHTML = "";
  items.forEach((it) => {
    const active = it.idx === manual;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "quality-item" + (active ? " active" : "");
    btn.setAttribute("role", "menuitemradio");
    btn.setAttribute("aria-checked", active ? "true" : "false");
    btn.innerHTML =
      '<i class="fi fi-rr-check quality-check" aria-hidden="true"></i>' +
      '<span class="quality-item-text"><span>' +
      esc(it.label) +
      '</span><span class="quality-item-sub">' +
      esc(it.sub) +
      "</span></span>";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      applyQualityLevel(it.idx);
    });
    qualityMenuList.appendChild(btn);
  });
}

/** idx = index ใน hls.levels, -1 = อัตโนมัติ (ABR) */
function applyQualityLevel(idx) {
  if (!hls) return;
  preferredQualityHeight = idx < 0 ? -1 : Number(hls.levels[idx]?.height) || null;
  qualityRelocks = 0;
  hls.currentLevel = idx;
  closeQualityMenu({ restoreFocus: true });
  updateQualityLabel();
  showPlayerUI();
}

function openQualityMenu() {
  if (!hls || qualityWrap.hidden) return;
  epPanel.classList.add("hidden");
  buildQualityMenu();
  qualityMenu.style.right = "";
  qualityMenu.classList.remove("hidden");
  btnQuality.setAttribute("aria-expanded", "true");
  const overflowLeft = qualityMenu.getBoundingClientRect().left - 8;
  if (overflowLeft < 0) qualityMenu.style.right = overflowLeft + "px";
  showPlayerUI();
  focusTVElement(
    qualityMenuList.querySelector(".quality-item.active") ||
      qualityMenuList.querySelector(".quality-item"),
  );
}

/** @param {{restoreFocus?: boolean}} [opts] restoreFocus = คืนโฟกัสให้ปุ่ม (รีโมท/คีย์บอร์ด) */
function closeQualityMenu({ restoreFocus = false } = {}) {
  if (qualityMenu.classList.contains("hidden")) return;
  qualityMenu.classList.add("hidden");
  btnQuality.setAttribute("aria-expanded", "false");
  if (restoreFocus) btnQuality.focus({ preventScroll: true });
}

btnQuality.addEventListener("click", (e) => {
  e.stopPropagation();
  if (qualityMenu.classList.contains("hidden")) openQualityMenu();
  else closeQualityMenu({ restoreFocus: true });
});
qualityMenu.addEventListener("click", (e) => e.stopPropagation());

epPanelClose.addEventListener("click", () => {
  epPanel.classList.add("hidden");
  btnEpisodes.focus({ preventScroll: true });
});

// Keep interactions inside panel from bubbling to overlay close handler.
epPanel.addEventListener("click", (e) => {
  e.stopPropagation();
});

function renderEpPanel() {
  const seasonTabs = crossSeasonSeasons.filter(
    (season) => Array.isArray(season.stations) && season.stations.length > 0,
  );
  if (epPanelTabs && seasonTabs.length > 1) {
    const hasSelectedSeason = seasonTabs.some(
      (season) => season.title === epPanelSeasonFilter,
    );
    if (!hasSelectedSeason)
      epPanelSeasonFilter = currentSeasonTitle || seasonTabs[0].title;

    epPanelTabs.innerHTML = seasonTabs
      .map((season) => {
        const activeClass =
          season.title === epPanelSeasonFilter ? " active" : "";
        return `<button class="ep-season-tab${activeClass}" data-season="${esc(season.title)}">${esc(season.title)}</button>`;
      })
      .join("");
    epPanelTabs.classList.remove("hidden");

    epPanelTabs.querySelectorAll(".ep-season-tab").forEach((btn, idx) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        epPanelSeasonFilter = seasonTabs[idx].title;
        renderEpPanel();
      });
    });
  } else if (epPanelTabs) {
    epPanelTabs.classList.add("hidden");
    epPanelTabs.innerHTML = "";
  }

  const selectedSeason = seasonTabs.find(
    (season) => season.title === epPanelSeasonFilter,
  );
  const panelStations = selectedSeason?.stations || currentStations;
  const panelReferer = selectedSeason?.referer ?? inheritedRefererCache;

  epPanelGrid.innerHTML = "";
  panelStations.forEach((station, i) => {
    const card = document.createElement("div");
    const isActive = panelStations === currentStations && i === currentIndex;
    card.className = "ep-card" + (isActive ? " active" : "");
    card.tabIndex = 0;
    card.setAttribute("role", "button");

    const thumbEl = station.image
      ? `<img class="ep-card-thumb" src="${esc(station.image)}" alt="" loading="lazy" onerror="this.outerHTML='<div class=ep-card-thumb-ph>▶</div>'">`
      : `<div class="ep-card-thumb-ph">▶</div>`;

    const isTrack =
      /^(พากย์ไทย|ซับไทย|บรรยายไทย|พากย์.+|ซับ.+|Thai|English|Japanese|Sub\s?Thai|Thai\s?Dub|Dub|Sub)$/i.test(
        station.name,
      );
    const actresses = station.meta?.actresses;
    const actressStr = Array.isArray(actresses)
      ? actresses.join(", ")
      : typeof actresses === "string"
        ? actresses
        : "";
    let label;
    if (actressStr) {
      // AV: show name as main, actresses as sub
      label = { ep: station.name || `Ep. ${i + 1}`, title: actressStr };
    } else if (isTrack && moviePartMode) {
      // Movie parts: main = ชื่อภาคของแท็บที่เลือก, sub = track เสียง
      label = {
        ep: selectedSeason?.partTitle || selectedSeason?.title || playerSectionTitle,
        title: station.name,
      };
    } else if (isTrack && playerSectionTitle) {
      label = { ep: playerSectionTitle, title: station.name };
    } else if (isAvMode) {
      // AV without actress data: show station name directly
      label = { ep: station.name || `Ep. ${i + 1}`, title: "" };
    } else {
      label = splitEpisodeLabel(station.name, i + 1);
    }
    const playingBadge = isActive
      ? `<span class="ep-card-playing">กำลังเล่น</span>`
      : "";

    const titleEl = label.title
      ? `<div class="ep-card-title">${esc(label.title)}</div>`
      : "";
    card.innerHTML = `<div class="ep-card-media">${thumbEl}${playingBadge}</div><div class="ep-card-content"><div class="ep-card-label"><div class="ep-card-epno">${esc(label.ep)}</div>${titleEl}</div></div>`;

    card.addEventListener("click", () => {
      currentStations = panelStations;
      // Movie: เปลี่ยน track เสียง → rebuild queue รอบ track ใหม่ (ให้ Next/Prev ตามภาคของ track นั้น)
      if (moviePartMode) {
        const tName = panelStations[i]?.name || "";
        if (normalizeKey(tName) !== normalizeKey(moviePartQueueTrack))
          rebuildMoviePartQueue(tName);
      }
      playEpisode(i, panelReferer, { keepPosition: true });
      renderEpPanel(); // refresh active state
    });
    card.addEventListener("keydown", (e) => {
      if (eventKey(e) === "Enter" || eventKey(e) === " ") {
        e.preventDefault();
        card.click();
      }
    });

    epPanelGrid.appendChild(card);
  });

  // scroll active card into view
  setTimeout(() => {
    epPanelGrid
      .querySelector(".ep-card.active")
      ?.scrollIntoView({ block: "nearest" });
  }, 50);
}

// Close panel when clicking outside
playerOverlay.addEventListener("click", (e) => {
  if (!qualityMenu.classList.contains("hidden") && !qualityWrap.contains(e.target)) {
    closeQualityMenu();
  }
  if (!epPanel.contains(e.target) && e.target !== btnEpisodes) {
    if (!epPanel.classList.contains("hidden")) {
      epPanel.classList.add("hidden");
      btnEpisodes.focus({ preventScroll: true });
    }
  }
});

// Mute toggle
btnMute.addEventListener("click", () => {
  playerVideo.muted = !playerVideo.muted;
  updateVolumeUI();
});

// Volume slider
volumeSlider.addEventListener("input", () => {
  playerVideo.volume = volumeSlider.value;
  playerVideo.muted = playerVideo.volume === 0;
  updateVolumeUI();
});

const VOL_ICONS = {
  low: `<i class="fi fi-rr-volume-down" aria-hidden="true"></i>`,
  high: `<i class="fi fi-rr-volume" aria-hidden="true"></i>`,
  mute: `<i class="fi fi-rr-volume-mute" aria-hidden="true"></i>`,
};

function updateVolumeUI() {
  const v = playerVideo.volume;
  volumeSlider.value = v;
  const pct = v * 100;
  volumeSlider.style.background = `linear-gradient(to right, rgba(255,255,255,.9) ${pct}%, rgba(255,255,255,.3) ${pct}%)`;
  btnMute.innerHTML =
    playerVideo.muted || v === 0
      ? VOL_ICONS.mute
      : v < 0.5
        ? VOL_ICONS.low
        : VOL_ICONS.high;
}

// AirPlay / Remote Playback
//
// ปัญหาที่แก้ที่นี่: HLS.js ต่อวิดีโอผ่าน Media Source Extensions (MSE) โดยทำให้
// playerVideo.src = blob: URL ชี้ไปที่ MediaSource. blob: URL serialize ข้ามเครือข่าย
// ไปหา Apple TV / cast receiver ไม่ได้ → AirPlay เลย mirror ได้แค่ audio stream
// จากระบบเสียง ส่วนภาพค้างดำ (อาการที่ user เจอ)
//
// วิธีแก้: ก่อนเปิด picker ให้ tear down HLS.js แล้วตั้ง playerVideo.src = ไฟล์ m3u8
// ตรงๆ (native source) — Apple TV decode HLS ได้เอง เลยเล่นได้ทั้งภาพและเสียง.
// พอ disconnect ก็สลับกลับมาใช้ HLS.js สำหรับเล่น local ต่อ (เพราะ Chrome desktop
// เล่น native HLS ไม่ได้แน่นอนเนื่องจาก canPlayType="maybe" แต่จริงๆ ไม่รองรับ)
(function initAirPlay() {
  // Safari WebKit ใช้ native HLS อยู่แล้ว (setupVideoSource มี gate) →
  // ไม่ต้อง swap source ก่อน/หลัง cast. video element ต่อ stream เดิมตลอด
  // AirPlay session จึงเสถียร แม้เปลี่ยนตอน/เรื่องระหว่าง cast
  const isSafariWebKit =
    typeof playerVideo.webkitShowPlaybackTargetPicker === "function";

  // Helper: ยิงก่อนกด picker — สลับไปใช้ native source (เฉพาะ Chrome/Edge/Firefox)
  function prepareForCast() {
    const station = currentStations[currentIndex];
    // Safari + non-AV: source เป็น native อยู่แล้ว ไม่ต้อง swap
    // Safari + AV: เล่นด้วย hls.js (MSE) → ต้อง swap เป็น native ก่อน cast
    if (isSafariWebKit && (!station || !isProxiedHlsStream(station.url)))
      return true;
    if (!station) return false;
    const savedTime = playerVideo.currentTime || 0;
    const wasPlaying = !playerVideo.paused;
    setupVideoSource(station.url, inheritedRefererCache, {
      forceNative: true,
      startTime: savedTime,
      autoplay: wasPlaying,
      trackMode: getStationTrackMode(station),
    });
    return true;
  }

  // Helper: สลับกลับไปใช้ HLS.js สำหรับเล่น local หลัง disconnect (Chrome path)
  function restoreLocalPlayback() {
    const station = currentStations[currentIndex];
    if (!station) return;
    // Safari + non-AV: native ต่อเนื่องเอง ไม่ต้อง swap
    // Safari + AV: swap กลับไป hls.js เพื่อให้ seek ทำงานหลังหยุด cast
    if (isSafariWebKit && !isProxiedHlsStream(station.url)) return;
    const savedTime = playerVideo.currentTime || 0;
    const wasPlaying = !playerVideo.paused;
    setupVideoSource(station.url, inheritedRefererCache, {
      forceNative: false,
      startTime: savedTime,
      autoplay: wasPlaying,
      trackMode: getStationTrackMode(station),
    });
  }

  // WebKit AirPlay API — Safari on macOS / iOS → Apple TV, AirPlay speakers
  if (typeof playerVideo.webkitShowPlaybackTargetPicker === "function") {
    playerVideo.addEventListener(
      "webkitplaybacktargetavailabilitychanged",
      (e) => {
        btnAirPlay.hidden = e.availability !== "available";
      },
    );
    playerVideo.addEventListener(
      "webkitcurrentplaybacktargetiswirelesschanged",
      () => {
        const casting = !!playerVideo.webkitCurrentPlaybackTargetIsWireless;
        btnAirPlay.classList.toggle("casting", casting);
        btnAirPlay.title = casting
          ? "กำลัง Cast อยู่ — คลิกเพื่อหยุด"
          : "AirPlay / Cast to TV";
        // Disconnect → สลับกลับไป HLS.js เพื่อเล่น local ต่อ
        if (!casting) restoreLocalPlayback();
      },
    );
    btnAirPlay.addEventListener("click", () => {
      // non-AV: prepareForCast() เป็น no-op (native HLS อยู่แล้ว)
      // AV: กำลังเล่นด้วย hls.js (blob/MSE) → swap เป็น native ก่อน เพื่อให้ Apple TV รับภาพได้
      prepareForCast();
      try {
        playerVideo.webkitShowPlaybackTargetPicker();
      } catch (e) {
        console.warn(e);
      }
    });
  }
  // W3C Remote Playback API — Chrome (รองรับ AirPlay บน macOS ผ่าน system picker)
  else if (playerVideo.remote) {
    playerVideo.remote
      .watchAvailability((available) => {
        btnAirPlay.hidden = !available;
      })
      .catch(() => {
        btnAirPlay.hidden = false;
      });
    playerVideo.remote.addEventListener("connecting", () => {
      btnAirPlay.classList.add("casting");
      btnAirPlay.title = "กำลังเชื่อมต่อ...";
    });
    playerVideo.remote.addEventListener("connect", () => {
      btnAirPlay.classList.add("casting");
      btnAirPlay.title = "กำลัง Cast อยู่ — คลิกเพื่อหยุด";
    });
    playerVideo.remote.addEventListener("disconnect", () => {
      btnAirPlay.classList.remove("casting");
      btnAirPlay.title = "AirPlay / Cast to TV";
      restoreLocalPlayback();
    });
    btnAirPlay.addEventListener("click", () => {
      prepareForCast();
      setTimeout(() => {
        playerVideo.remote.prompt().catch((err) => {
          // ผู้ใช้กดยกเลิก picker → สลับกลับไป HLS.js เพราะ Chrome desktop
          // ไม่สามารถเล่น native HLS ได้ (canPlayType lies) — ถ้าไม่ swap กลับ
          // local playback จะค้าง
          if (err && err.name !== "NotAllowedError") console.warn(err);
          restoreLocalPlayback();
        });
      }, 50);
    });
  }
})();

// Fullscreen — รองรับ vendor prefix สำหรับ TV browser เก่า (TizenBrowser/WebKit)
function getFullscreenElement() {
  return (
    document.fullscreenElement ||
    document.webkitFullscreenElement ||
    document.webkitCurrentFullScreenElement ||
    document.mozFullScreenElement ||
    document.msFullscreenElement ||
    null
  );
}
function requestFullscreenOn(el) {
  const fn =
    el.requestFullscreen ||
    el.webkitRequestFullscreen ||
    el.webkitRequestFullScreen ||
    el.mozRequestFullScreen ||
    el.msRequestFullscreen;
  if (fn) {
    try {
      fn.call(el);
      return true;
    } catch (e) {}
  }
  // WebKit เก่า (Tizen/iOS): fullscreen ได้เฉพาะ <video>
  if (typeof playerVideo.webkitEnterFullscreen === "function") {
    try {
      playerVideo.webkitEnterFullscreen();
      return true;
    } catch (e) {}
  }
  return false;
}
function exitFullscreenNow() {
  const fn =
    document.exitFullscreen ||
    document.webkitExitFullscreen ||
    document.webkitCancelFullScreen ||
    document.mozCancelFullScreen ||
    document.msExitFullscreen;
  if (fn) {
    try {
      fn.call(document);
      return true;
    } catch (e) {}
  }
  if (typeof playerVideo.webkitExitFullscreen === "function") {
    try {
      playerVideo.webkitExitFullscreen();
      return true;
    } catch (e) {}
  }
  return false;
}
btnFullscreen.addEventListener("click", () => {
  if (!getFullscreenElement()) {
    requestFullscreenOn(playerOverlay);
  } else {
    exitFullscreenNow();
  }
});

/* ===== Picture-in-Picture ===== */
// Prefer Document PiP (resizable, with controls) → fallback to Video PiP
const hasDocPip = typeof documentPictureInPicture !== "undefined";
const hasVideoPip = typeof playerVideo.requestPictureInPicture === "function";
if (hasDocPip || hasVideoPip) btnPip.hidden = false;

let docPipWindow = null;

async function togglePip() {
  // If already in Document PiP → close it
  if (docPipWindow) {
    docPipWindow.close();
    docPipWindow = null;
    btnPip.classList.remove("active");
    return;
  }
  // If already in Video PiP → exit
  if (document.pictureInPictureElement) {
    await document.exitPictureInPicture();
    btnPip.classList.remove("active");
    return;
  }

  // Try Document PiP first (resizable, custom controls)
  if (hasDocPip) {
    try {
      docPipWindow = await documentPictureInPicture.requestWindow({
        width: 480,
        height: 270,
      });

      // Copy stylesheets for controls styling
      const pipDoc = docPipWindow.document;
      pipDoc.documentElement.style.cssText =
        "margin:0;padding:0;background:#000;overflow:hidden;height:100%";
      pipDoc.body.style.cssText =
        "margin:0;padding:0;background:#000;display:flex;align-items:center;justify-content:center;height:100%;position:relative";

      // Move video to PiP window
      const wrapper = pipDoc.createElement("div");
      wrapper.style.cssText =
        "width:100%;height:100%;position:relative;display:flex;align-items:center;justify-content:center;background:#000";

      // Style the video in PiP
      playerVideo.style.cssText = "width:100%;height:100%;object-fit:contain";
      wrapper.appendChild(playerVideo);

      // Simple overlay controls
      const controls = pipDoc.createElement("div");
      controls.style.cssText =
        "position:absolute;bottom:0;left:0;right:0;display:flex;align-items:center;justify-content:center;gap:16px;padding:12px;background:linear-gradient(transparent,rgba(0,0,0,.8));opacity:0;transition:opacity .2s";
      wrapper.addEventListener(
        "mouseenter",
        () => (controls.style.opacity = "1"),
      );
      wrapper.addEventListener(
        "mouseleave",
        () => (controls.style.opacity = "0"),
      );

      const makeBtn = (label, onClick) => {
        const b = pipDoc.createElement("button");
        b.textContent = label;
        b.style.cssText =
          "background:rgba(255,255,255,.15);border:none;color:#fff;font-size:16px;cursor:pointer;padding:6px 10px;border-radius:6px";
        b.addEventListener("click", onClick);
        return b;
      };

      controls.appendChild(
        makeBtn("⏮", () => {
          const t = resolveAdjacentEpisode(-1);
          if (t?.type === "local") playEpisode(t.index, inheritedRefererCache);
          else if (t) playEpisodeFromQueue(t.queueIndex);
        }),
      );
      controls.appendChild(makeBtn("⏪", rewind10));
      const playPauseBtn = makeBtn(playerVideo.paused ? "▶" : "⏸", () =>
        togglePlayPause(),
      );
      controls.appendChild(playPauseBtn);
      playerVideo.addEventListener(
        "play",
        () => (playPauseBtn.textContent = "⏸"),
      );
      playerVideo.addEventListener(
        "pause",
        () => (playPauseBtn.textContent = "▶"),
      );
      controls.appendChild(makeBtn("⏩", forward10));
      controls.appendChild(
        makeBtn("⏭", () => {
          const t = resolveAdjacentEpisode(1);
          if (t?.type === "local") playEpisode(t.index, inheritedRefererCache);
          else if (t) playEpisodeFromQueue(t.queueIndex);
        }),
      );

      wrapper.appendChild(controls);
      pipDoc.body.appendChild(wrapper);

      btnPip.classList.add("active");

      // When PiP window closes → move video back
      docPipWindow.addEventListener("pagehide", () => {
        playerVideo.style.cssText = "";
        const notice = document.getElementById("player-notice");
        playerOverlay.insertBefore(playerVideo, notice);
        docPipWindow = null;
        btnPip.classList.remove("active");
      });
      return;
    } catch (e) {
      console.warn("Document PiP failed, trying video PiP:", e);
    }
  }

  // Fallback: standard Video PiP
  if (hasVideoPip) {
    try {
      await playerVideo.requestPictureInPicture();
      btnPip.classList.add("active");
    } catch (e) {
      showPlayerNotice("PiP ไม่รองรับในเบราว์เซอร์นี้", 3000);
    }
  }
}

btnPip.addEventListener("click", togglePip);

// Track video PiP state changes (for standard PiP fallback)
playerVideo.addEventListener("enterpictureinpicture", () =>
  btnPip.classList.add("active"),
);
playerVideo.addEventListener("leavepictureinpicture", () =>
  btnPip.classList.remove("active"),
);

/* ===== Auto-hide UI ===== */
let idleTimer = null;
/**
 * เวลายกนิ้วล่าสุด — event เมาส์ (mousemove/click) ที่ตามมาภายใน TOUCH_CLICK_MS
 * คือ event ที่ browser มือถือจำลองจากการแตะจอ ไม่ใช่เมาส์จริง
 */
let _lastTouchEndAt = 0;
const TOUCH_CLICK_MS = 600;
/** เมาส์ค้างอยู่บนแถบควบคุม/หัว player → ไม่ auto-hide (นับเฉพาะ mouse — touch แตะแล้ว hover ค้าง) */
let mouseOverPlayerControls = false;

/** กดค้างบน video นานเท่านี้ (ms) โดยไม่ขยับเกิน HOLD_SPEED_MOVE_PX → เล่นเร็ว HOLD_SPEED_RATE เท่าจนกว่าจะปล่อย */
const HOLD_SPEED_MS = 500;
const HOLD_SPEED_MOVE_PX = 10;
const HOLD_SPEED_RATE = 2;
/** การกดที่ยังไม่ปล่อย: { x, y, touch, active, timer } — active = กำลังเล่นเร็วอยู่ */
let _holdPress = null;
/** การกดครั้งนี้กลายเป็นเล่นเร็วไปแล้ว → ตอนปล่อยต้องไม่นับเป็นแตะ/คลิก (ล้างตอนเริ่มกดครั้งใหม่) */
let _holdUsed = false;

function showPlayerUI() {
  hideSeekOnlyUI();
  playerOverlay.classList.add("show-ui");
  clearTimeout(idleTimer);
  // ไม่ auto-hide ตอนแผงเลือกตอนเปิดอยู่ — ผู้ใช้กำลังเลือก ไม่ควรให้หายเอง
  if (
    !playerVideo.paused &&
    epPanel.classList.contains("hidden") &&
    qualityMenu.classList.contains("hidden") &&
    !mouseOverPlayerControls
  ) {
    idleTimer = setTimeout(() => {
      playerOverlay.classList.remove("show-ui");
      epPanel.classList.add("hidden");
      closeQualityMenu();
    }, 3000);
  }
}

/** เวลาที่โหมด seekbar อย่างเดียวค้างไว้หลัง seek ครั้งสุดท้าย (ms) */
const SEEK_ONLY_HIDE_MS = 1500;
let seekOnlyTimer = null;

/**
 * โหมด seekbar อย่างเดียว (.seek-only): ซ่อนปุ่ม/header เหลือ seekbar ชิดขอบล่าง
 * ใช้ตอน swipe scrub บนมือถือ และกดซ้าย/ขวาตอนโฟกัสอยู่ที่ seekbar
 * ถ้า control เต็มชุด / แผงเลือกตอนโชว์อยู่ จะซ่อนทิ้งก่อน
 * @param {{hold?: boolean}} [opts] hold = ค้างไว้ไม่ตั้งเวลาซ่อน (ระหว่างนิ้วยังลากอยู่)
 */
function showSeekOnlyUI({ hold = false } = {}) {
  playerOverlay.classList.remove("show-ui");
  epPanel.classList.add("hidden");
  closeQualityMenu();
  clearTimeout(idleTimer);
  clearTimeout(seekOnlyTimer);
  playerOverlay.classList.remove("seek-only-out");
  playerOverlay.classList.add("seek-only");
  if (!hold)
    seekOnlyTimer = setTimeout(
      () => hideSeekOnlyUI({ fade: true }),
      SEEK_ONLY_HIDE_MS,
    );
}

/** ระยะ fade ของ #player-bar (ตรงกับ transition ใน style.css) */
const PLAYER_BAR_FADE_MS = 300;

/**
 * ออกจากโหมด seekbar อย่างเดียว
 * fade = ค่อยๆ จางโดยคง layout เดิมไว้จนจางหมด (กันแถวปุ่มโผล่วูบ/seekbar กระโดดระหว่าง fade)
 * @param {{fade?: boolean}} [opts]
 */
function hideSeekOnlyUI({ fade = false } = {}) {
  clearTimeout(seekOnlyTimer);
  if (fade && playerOverlay.classList.contains("seek-only")) {
    playerOverlay.classList.add("seek-only-out");
    seekOnlyTimer = setTimeout(() => hideSeekOnlyUI(), PLAYER_BAR_FADE_MS);
    return;
  }
  playerOverlay.classList.remove("seek-only", "seek-only-out");
}

/** เมาส์ขยับ → เรียกแถบควบคุม (ข้าม mousemove จำลองหลังแตะจอ — การแตะจัดการเองใน endSwipe / handleSideTap) */
playerOverlay.addEventListener("mousemove", () => {
  if (Date.now() - _lastTouchEndAt < TOUCH_CLICK_MS) return;
  if (_holdPress && _holdPress.active) return;
  showPlayerUI();
});
["player-bar", "player-header"].forEach((id) => {
  const el = document.getElementById(id);
  el.addEventListener("pointerenter", (e) => {
    if (e.pointerType !== "mouse") return;
    mouseOverPlayerControls = true;
    clearTimeout(idleTimer);
  });
  el.addEventListener("pointerleave", (e) => {
    if (e.pointerType !== "mouse") return;
    mouseOverPlayerControls = false;
    if (playerOverlay.classList.contains("show-ui")) showPlayerUI();
  });
});
/**
 * แตะตอนแถบควบคุมซ่อนอยู่ = แค่เรียกแถบขึ้นมา ไม่สลับเล่น/หยุด
 * (เรียกแถบตอนยกนิ้วใน endSwipe — ถ้าเป็น swipe จะไม่เรียก)
 */
let _tapRevealedUI = false;
playerOverlay.addEventListener(
  "touchstart",
  () => {
    _tapRevealedUI = !playerOverlay.classList.contains("show-ui");
  },
  { passive: true },
);

// Swipe left/right บน player → real-time scrub ตามสัดส่วน (ปัดเต็มจอ = ความยาวทั้งเรื่อง)
// ไม่นับ swipe ที่เริ่มบนแถบควบคุม/แผงต่างๆ (ลาก seekbar, volume, เลื่อนแผงเลือกตอน)
const SWIPE_EXCLUDE =
  "#player-header, #player-bar, #ep-panel, #skip-segment-btn, #upnext-toast";
/**
 * scrub ได้ไกลสุดถึง duration - ค่านี้ (วินาที): ถ้า seek ชนท้ายไฟล์ตอน pause จะไม่เกิด ended
 * แล้ว play() ตอนยกนิ้วจะเริ่มเล่นใหม่จากต้นเรื่อง → เว้นไว้ให้เล่นจบเองแล้ว onended ทำงานปกติ
 */
const SWIPE_END_MARGIN = 1;
let _swipeStart = null; // { x, y, time }
let _swipeHandled = false;
let _swipeWasPlaying = false;

playerOverlay.addEventListener(
  "touchstart",
  (e) => {
    if (e.touches.length === 1) _swipeHandled = false;
    if (e.touches.length !== 1 || e.target.closest(SWIPE_EXCLUDE)) {
      _swipeStart = null;
      return;
    }
    _swipeStart = {
      x: e.touches[0].clientX,
      y: e.touches[0].clientY,
      time: playerVideo.currentTime,
    };
  },
  { passive: true },
);

playerOverlay.addEventListener(
  "touchmove",
  (e) => {
    if (_holdPress && _holdPress.active) {
      if (e.cancelable) e.preventDefault();
      return;
    }
    if (
      !_swipeStart ||
      e.touches.length !== 1 ||
      !(playerVideo.duration > 0 && isFinite(playerVideo.duration))
    )
      return;
    const dx = e.touches[0].clientX - _swipeStart.x;
    const dy = e.touches[0].clientY - _swipeStart.y;

    if (!_swipeHandled) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      _swipeHandled = true;
      cancelSideTap();
      showSeekOnlyUI({ hold: true });
      _swipeWasPlaying = !playerVideo.paused;
      if (_swipeWasPlaying) playerVideo.pause();
      _swipeStart.x = e.touches[0].clientX;
      _swipeStart.time = playerVideo.currentTime;
    }

    e.preventDefault();
    const scrubDx = e.touches[0].clientX - _swipeStart.x;
    const secs = (scrubDx / window.innerWidth) * playerVideo.duration;
    playerVideo.currentTime = Math.max(
      0,
      Math.min(
        playerVideo.duration - SWIPE_END_MARGIN,
        _swipeStart.time + secs,
      ),
    );
    showSeekPreviewAt(playerVideo.currentTime);
  },
  { passive: false },
);

/**
 * ยกนิ้ว / ระบบยกเลิก touch
 * - ไม่ใช่ swipe (แตะ) → เรียกแถบควบคุม
 * - swipe → ซ่อนภาพตัวอย่าง, seekbar ค้างไว้สักพักแล้วหายเอง, เล่นต่อถ้าเดิมเล่นอยู่
 */
function endSwipe(e) {
  _lastTouchEndAt = Date.now();
  _swipeStart = null;
  stopHoldSpeed();
  if (_holdUsed) return;
  if (!_swipeHandled) {
    /** แตะบน video ฝั่งซ้าย/ขวา → ยังไม่เรียกแถบ รอ handleSideTap ตัดสินว่าแตะเดียว (เรียกแถบ) หรือ double tap (seek เงียบๆ) */
    const touch = e && e.type === "touchend" && e.changedTouches && e.changedTouches[0];
    if (touch && e.target === playerVideo && tapZone(touch.clientX)) return;
    showPlayerUI();
    return;
  }
  seekPreview.classList.add("hidden");
  showSeekOnlyUI();
  if (_swipeWasPlaying) playerVideo.play().catch(() => {});
}
playerOverlay.addEventListener("touchend", endSwipe, { passive: true });
playerOverlay.addEventListener("touchcancel", endSwipe, { passive: true });

/** ช่วงเวลาระหว่างแตะที่นับเป็น double tap (และแตะรัวต่อเพื่อ seek เพิ่ม) */
const DOUBLE_TAP_MS = 300;
/**
 * แตะที่ฝั่งซ้าย/ขวา 1/3 ของจอ: { zone: -1|1, at, action } — action = สิ่งที่แตะเดียวจะทำ (รอดูว่ามีแตะที่สองไหม)
 * แตะที่สองในฝั่งเดียวกันภายใน DOUBLE_TAP_MS → seek ย้อน/ข้ามตาม seekStepSeconds() และแตะรัวต่อ seek เพิ่ม
 */
let _sideTap = null;

function flushSideTap() {
  if (!_sideTap) return;
  clearTimeout(_sideTap.timer);
  const action = _sideTap.action;
  _sideTap = null;
  if (action) action();
}

function cancelSideTap() {
  if (_sideTap) clearTimeout(_sideTap.timer);
  _sideTap = null;
}

function tapZone(clientX) {
  const rect = playerVideo.getBoundingClientRect();
  if (!(rect.width > 0)) return 0;
  const x = (clientX - rect.left) / rect.width;
  return x < 1 / 3 ? -1 : x > 2 / 3 ? 1 : 0;
}

/** @param {() => void | null} singleAction สิ่งที่ต้องทำถ้าเป็นแตะเดียว */
function handleSideTap(zone, singleAction) {
  const now = Date.now();
  if (_sideTap && _sideTap.zone === zone && now - _sideTap.at < DOUBLE_TAP_MS) {
    clearTimeout(_sideTap.timer);
    _sideTap = { zone, at: now, action: null, timer: null };
    seekBySeconds(zone * seekStepSeconds());
    return;
  }
  flushSideTap();
  _sideTap = {
    zone,
    at: now,
    action: singleAction,
    timer: setTimeout(flushSideTap, DOUBLE_TAP_MS),
  };
}

// Click on video toggles play/pause (ยกเว้นหลัง swipe / แตะเพื่อเรียกแถบควบคุม)
// แตะจอ (touch) ฝั่งซ้าย/ขวา → รอแยก single / double tap ก่อน (handleSideTap)
playerVideo.addEventListener("click", (e) => {
  if (_holdUsed) return;
  if (_swipeHandled) {
    _swipeHandled = false;
    return;
  }
  const zone =
    Date.now() - _lastTouchEndAt < TOUCH_CLICK_MS ? tapZone(e.clientX) : 0;
  if (zone) {
    const revealed = _tapRevealedUI;
    _tapRevealedUI = false;
    handleSideTap(zone, () => {
      showPlayerUI();
      if (!revealed) togglePlayPause();
    });
    return;
  }
  flushSideTap();
  if (_tapRevealedUI) {
    _tapRevealedUI = false;
    return;
  }
  togglePlayPause();
});

/* ===== กดค้างเพื่อเล่นเร็ว 2x ===== */
function startHoldPress(x, y, touch) {
  stopHoldSpeed();
  _holdPress = {
    x,
    y,
    touch,
    active: false,
    timer: setTimeout(activateHoldSpeed, HOLD_SPEED_MS),
  };
}

function activateHoldSpeed() {
  if (
    !_holdPress ||
    playerVideo.paused ||
    playerVideo.ended ||
    docPipWindow ||
    isCurrentlyCasting() ||
    !epPanel.classList.contains("hidden") ||
    !qualityMenu.classList.contains("hidden")
  )
    return;
  _holdPress.active = true;
  _holdUsed = true;
  _swipeStart = null;
  cancelSideTap();
  clearTimeout(idleTimer);
  playerOverlay.classList.remove("show-ui");
  playerOverlay.classList.add("hold-speed");
  playerVideo.playbackRate = HOLD_SPEED_RATE;
}

/** ปล่อย / ยกเลิกการกดค้าง → กลับความเร็วปกติ (เรียกซ้ำได้) */
function stopHoldSpeed() {
  if (!_holdPress) return;
  clearTimeout(_holdPress.timer);
  const wasActive = _holdPress.active;
  _holdPress = null;
  if (!wasActive) return;
  _tapRevealedUI = false;
  playerOverlay.classList.remove("hold-speed");
  playerVideo.playbackRate = 1;
}

/** ขยับเกินระยะก่อนครบเวลา = ปัด/ลาก ไม่ใช่กดค้าง */
function cancelHoldOnMove(x, y) {
  if (!_holdPress || _holdPress.active) return;
  if (
    Math.abs(x - _holdPress.x) >= HOLD_SPEED_MOVE_PX ||
    Math.abs(y - _holdPress.y) >= HOLD_SPEED_MOVE_PX
  )
    stopHoldSpeed();
}

playerOverlay.addEventListener(
  "touchstart",
  (e) => {
    if (e.touches.length === 1) _holdUsed = false;
    if (e.touches.length !== 1 || e.target !== playerVideo) {
      stopHoldSpeed();
      return;
    }
    startHoldPress(e.touches[0].clientX, e.touches[0].clientY, true);
  },
  { passive: true },
);
playerOverlay.addEventListener(
  "touchmove",
  (e) => cancelHoldOnMove(e.touches[0].clientX, e.touches[0].clientY),
  { passive: true },
);

/** เมาส์: ข้าม mousedown ที่ browser จำลองหลังแตะจอ */
playerVideo.addEventListener("mousedown", (e) => {
  if (Date.now() - _lastTouchEndAt < TOUCH_CLICK_MS) return;
  _holdUsed = false;
  if (e.button !== 0 || e.ctrlKey) return;
  startHoldPress(e.clientX, e.clientY, false);
});
window.addEventListener("mousemove", (e) =>
  cancelHoldOnMove(e.clientX, e.clientY),
);
window.addEventListener("mouseup", stopHoldSpeed);
window.addEventListener("blur", stopHoldSpeed);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopHoldSpeed();
});
playerVideo.addEventListener("pause", stopHoldSpeed);

/** กดค้างด้วยนิ้ว → ไม่ให้เมนูของ browser เด้ง (คลิกขวาด้วยเมาส์ยังใช้ได้) */
playerVideo.addEventListener("contextmenu", (e) => {
  if (
    (_holdPress && _holdPress.touch) ||
    Date.now() - _lastTouchEndAt < TOUCH_CLICK_MS
  )
    e.preventDefault();
});

function resetProgress() {
  isScrubbing = false;
  playerSeek.value = 0;
  playerSeek.style.background = `linear-gradient(to right, var(--accent) 0%, rgba(255,255,255,.3) 0%)`;
  playerTime.textContent = "0:00 / 0:00";
}

function formatTime(secs) {
  if (!isFinite(secs)) return "0:00:00";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60)
    .toString()
    .padStart(2, "0");
  const s = Math.floor(secs % 60)
    .toString()
    .padStart(2, "0");
  return `${h}:${m}:${s}`;
}

function splitEpisodeLabel(name, index) {
  const fallbackEp = `Ep. ${index}`;
  if (!name) return { ep: fallbackEp, title: "" };

  const trimmed = String(name).trim();
  const normalized = trimmed
    .replace(/\s+/g, " ")
    .replace(/[‐‑‒–—−]/g, "-")
    .trim();
  const enMatch = normalized.match(
    /^(?:ep|episode)\.?\s*(\d+)(?:\s*[-:]\s*(.+)|\s+(.+))?$/i,
  );
  if (enMatch) {
    const ep = `Ep. ${enMatch[1]}`;
    const title = (enMatch[2] || enMatch[3] || "").trim();
    return { ep, title };
  }

  const thMatch = normalized.match(
    /^(?:ตอนที่|ตอน)\s*(\d+)(?:\s*[-:]\s*(.+)|\s+(.+))?$/u,
  );
  if (thMatch) {
    const ep = `ตอน ${thMatch[1]}`;
    let title = (thMatch[2] || thMatch[3] || "").trim();
    if (!title) {
      title = normalized
        .replace(/^(?:ตอนที่|ตอน)\s*\d+\s*/u, "")
        .replace(/^[-:]\s*/, "")
        .trim();
    }
    return { ep, title };
  }

  // Unknown format: keep full label as title.
  const hasThai = /[\u0E00-\u0E7F]/.test(normalized);
  return { ep: hasThai ? `ตอน ${index}` : fallbackEp, title: normalized };
}

function formatSeasonEpisodeMeta(seasonTitle, stationName, fallbackIndex) {
  const label = splitEpisodeLabel(stationName, fallbackIndex);
  const normalizedSeason = String(seasonTitle || "").trim() || "Season";
  return {
    meta: `${normalizedSeason} - ${label.ep}`,
    title: label.title || stationName || "",
  };
}
/* ===== Skip OP/ED/recap (station.skip ใน playlist) ===== */
const SKIP_LABELS = {
  intro: "ข้ามหน้าเปิด",
  recap: "ข้ามย้อนความ",
  op: "ข้ามเพลงเปิด",
  "mixed-op": "ข้ามเพลงเปิด",
  ed: "ข้ามเพลงปิด",
  "mixed-ed": "ข้ามเพลงปิด",
};
/** เพลงเปิด/ปิดผสมฉาก (มีเนื้อเรื่องซ้อน) — แสดงปุ่มให้กดข้ามเองเท่านั้น ห้าม auto skip */
const MANUAL_ONLY_SKIP_TYPES = new Set(["mixed-op", "mixed-ed"]);
const AUTO_SKIP_STORAGE_KEY = "bkl-auto-skip";
let skipSegments = [];
let checkpoints = [];
let checkpointTitles = { prev: "", next: "" };
let activeSkipSegment = null;
let suppressedSkipSegments = new Set();
let skipSelfSeekAt = 0;
let lastPlaybackPos = 0;
let skipNoticeTimer = null;
let autoSkipEnabled = readAutoSkipPref();

function readAutoSkipPref() {
  try {
    return localStorage.getItem(AUTO_SKIP_STORAGE_KEY) === "1";
  } catch (_) {
    return false;
  }
}

function writeAutoSkipPref(enabled) {
  try {
    localStorage.setItem(AUTO_SKIP_STORAGE_KEY, enabled ? "1" : "0");
  } catch (_) {}
}

/**
 * อ่านช่วงข้ามจาก station.skip.segments (กรอกเองใน CMS หน้า "จัดการตอน")
 * ไม่มีข้อมูล = ไม่มีปุ่มข้าม
 */
function stationSkipSegments(station) {
  const segments = station?.skip?.segments;
  if (!Array.isArray(segments)) return [];
  return segments
    .map((seg) => ({
      type: seg?.type,
      start: Number(seg?.start),
      end: Number(seg?.end),
    }))
    .filter(
      (seg) =>
        SKIP_LABELS[seg.type] &&
        Number.isFinite(seg.start) &&
        Number.isFinite(seg.end) &&
        seg.start >= 0 &&
        seg.end > seg.start,
    )
    .sort((a, b) => a.start - b.start);
}

/** ล้างสถานะปุ่มข้ามของตอนก่อนหน้า */
function resetSkipSegments({ restoreFocus = true } = {}) {
  skipSegments = [];
  activeSkipSegment = null;
  suppressedSkipSegments = new Set();
  skipSelfSeekAt = 0;
  lastPlaybackPos = 0;
  if (restoreFocus) hideSkipButton();
  else skipSegmentBtn.classList.add("hidden");
  skipNotice.classList.add("hidden");
  clearTimeout(skipNoticeTimer);
  btnAutoSkip.hidden = true;
  resetCheckpoints({ restoreFocus });
}

/** ตั้งช่วงข้ามของตอนที่เริ่มเล่น */
function startSkipSegments(station) {
  resetSkipSegments();
  skipSegments = stationSkipSegments(station);
  if (!skipSegments.length) return;
  btnAutoSkip.hidden = false;
  renderAutoSkipButton();
  startCheckpoints();
}

/** เรียกทุก timeupdate — แสดง/ซ่อนปุ่มตามช่วงเวลา หรือข้ามเองถ้าเปิดข้ามอัตโนมัติ */
function updateSkipSegment() {
  updateCheckpointButtons();
  if (!skipSegments.length || playerVideo.readyState < 1) return;
  const t = Number(playerVideo.currentTime) || 0;
  if (!playerVideo.seeking) lastPlaybackPos = t;
  const seg =
    skipSegments.find((s) => t >= s.start && t < s.end - 1) || null;
  if (seg === activeSkipSegment) return;
  activeSkipSegment = seg;
  if (!seg) {
    hideSkipButton();
    return;
  }
  if (!upnextToast.classList.contains("hidden")) return;
  if (
    autoSkipEnabled &&
    !MANUAL_ONLY_SKIP_TYPES.has(seg.type) &&
    !suppressedSkipSegments.has(seg)
  ) {
    suppressedSkipSegments.add(seg);
    performSkip(seg, { auto: true });
    return;
  }
  showSkipButton(seg);
}

/** ต้องมี metadata แล้ว — ตั้ง currentTime ก่อนนั้น Chrome จะจำไว้เป็นจุดเริ่มของ source ถัดไป */
function performSkip(seg, { auto = false } = {}) {
  if (!seg || playerVideo.readyState < 1) return;
  hideSkipButton();
  activeSkipSegment = null;
  skipSelfSeekAt = Date.now();
  playerVideo.currentTime = seg.end;
  if (auto) showSkipNotice(`${SKIP_LABELS[seg.type]}แล้ว`);
}

/**
 * แสดงปุ่มข้ามแล้ว focus ให้ — ยกเว้นผู้ใช้กำลังเลื่อนอยู่บนแถบควบคุม/แผงเลือกตอน
 * (กันกด OK แล้วกลายเป็นข้ามแทนปุ่มที่ตั้งใจกด)
 */
function showSkipButton(seg) {
  skipSegmentBtn.textContent = SKIP_LABELS[seg.type];
  skipSegmentBtn.classList.remove("hidden");
  skipNotice.classList.add("hidden");
  clearTimeout(skipNoticeTimer);
  const active = document.activeElement;
  const userOnControls =
    playerOverlay.classList.contains("show-ui") &&
    active &&
    active !== btnPlayPause &&
    active !== document.body &&
    playerOverlay.contains(active);
  if (!epPanel.classList.contains("hidden") || userOnControls) return;
  focusTVElement(skipSegmentBtn);
}

/** ซ่อนปุ่มข้าม — ถ้า focus อยู่บนปุ่ม ย้ายกลับไปปุ่มเล่น/หยุด กัน focus ค้างบนปุ่มที่ซ่อนแล้ว */
function hideSkipButton() {
  if (skipSegmentBtn.classList.contains("hidden")) return;
  if (document.activeElement === skipSegmentBtn) focusTVElement(btnPlayPause);
  skipSegmentBtn.classList.add("hidden");
}

function showSkipNotice(text) {
  skipNotice.textContent = text;
  skipNotice.classList.remove("hidden");
  clearTimeout(skipNoticeTimer);
  skipNoticeTimer = setTimeout(() => skipNotice.classList.add("hidden"), 2500);
}

function renderAutoSkipButton() {
  btnAutoSkip.classList.toggle("active", autoSkipEnabled);
  btnAutoSkip.setAttribute("aria-pressed", String(autoSkipEnabled));
  const label = autoSkipEnabled ? "ข้ามอัตโนมัติ: เปิด" : "ข้ามอัตโนมัติ: ปิด";
  btnAutoSkip.title = label;
  btnAutoSkip.setAttribute("aria-label", label);
}

skipSegmentBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  performSkip(activeSkipSegment);
});

btnAutoSkip.addEventListener("click", (e) => {
  e.stopPropagation();
  autoSkipEnabled = !autoSkipEnabled;
  writeAutoSkipPref(autoSkipEnabled);
  renderAutoSkipButton();
  showPlayerUI();
});

/* ===== Checkpoint jump: 0:00 + เริ่ม/จบ ของทุกช่วงข้าม ===== */
const CHECKPOINT_NAMES = {
  intro: "หน้าเปิด",
  recap: "ย้อนความ",
  op: "เพลงเปิด",
  "mixed-op": "เพลงเปิด",
  ed: "เพลงปิด",
  "mixed-ed": "เพลงปิด",
};
/** จุดที่ห่างกันไม่ถึงค่านี้ (วิ) รวมเป็นจุดเดียว เช่น จบหน้าเปิด = เริ่มเพลงเปิด */
const CHECKPOINT_MERGE_SEC = 1;
/** จุดถัดไปต้องอยู่หลังเวลาปัจจุบันเกินค่านี้ — กดซ้ำตรงจุดเดิมแล้วไปจุดต่อไป */
const CHECKPOINT_NEXT_GAP_SEC = 1;
/** จุดก่อนหน้าต้องอยู่ก่อนเวลาปัจจุบันเกินค่านี้ — เพิ่งกระโดดมาแล้วกดย้อนจะไปจุดก่อนนั้น */
const CHECKPOINT_PREV_GAP_SEC = 3;
/** จุดที่อยู่ในช่วงท้ายไฟล์นี้ (วิ) ถูกแทนด้วยจุด "จบเรื่อง" (ท้ายไฟล์ → Up Next) */
const CHECKPOINT_END_GUARD_SEC = 2;

/**
 * จุดกระโดดของตอนนี้ เรียงตามเวลา — segment = ช่วงข้ามที่จุดนี้เป็นจุดเริ่ม
 * (กระโดดเข้าจุดเริ่มช่วง = ตั้งใจดูช่วงนั้น → ไม่ auto skip)
 * end = จุด "จบเรื่อง" ท้ายไฟล์ (มีเมื่อรู้ความยาวแล้ว) — จุดอื่นที่ชิดท้ายไฟล์ถูกแทนด้วยจุดนี้
 */
function buildCheckpoints() {
  const duration = Number(playerVideo.duration);
  const knownDuration = Number.isFinite(duration) && duration > 0;
  const limit = knownDuration ? duration - CHECKPOINT_END_GUARD_SEC : Infinity;
  const points = [{ time: 0, label: "เริ่มเรื่อง", segment: null }];
  for (const seg of skipSegments) {
    const name = CHECKPOINT_NAMES[seg.type];
    points.push({ time: seg.start, label: `เริ่ม${name}`, segment: seg });
    points.push({ time: seg.end, label: `จบ${name}`, segment: null });
  }
  points.sort((a, b) => a.time - b.time);
  const merged = [];
  for (const p of points) {
    if (p.time > limit) continue;
    const last = merged[merged.length - 1];
    if (last && p.time - last.time < CHECKPOINT_MERGE_SEC) {
      if (!last.segment && p.segment) {
        last.segment = p.segment;
        last.label = p.label;
      }
      continue;
    }
    merged.push({ ...p });
  }
  if (knownDuration)
    merged.push({ time: duration, label: "จบเรื่อง", segment: null, end: true });
  return merged;
}

function findCheckpoint(direction, t) {
  if (direction > 0)
    return checkpoints.find((p) => p.time > t + CHECKPOINT_NEXT_GAP_SEC) || null;
  for (let i = checkpoints.length - 1; i >= 0; i--) {
    if (checkpoints[i].time < t - CHECKPOINT_PREV_GAP_SEC) return checkpoints[i];
  }
  return null;
}

function checkpointText(p) {
  return `${p.label} ${formatTime(p.time)}`;
}

/** title/aria-label บอกจุดที่จะไป + จางเมื่อไม่มีจุด (ไม่ disabled กัน focus รีโมทหลุด) */
function renderCheckpointButton(btn, key, target, prefix, emptyText) {
  const title = target ? `${prefix}: ${checkpointText(target)}` : emptyText;
  if (checkpointTitles[key] === title) return;
  checkpointTitles[key] = title;
  btn.title = title;
  btn.setAttribute("aria-label", title);
  btn.classList.toggle("no-target", !target);
}

function updateCheckpointButtons() {
  if (!checkpoints.length) return;
  const t = Number(playerVideo.currentTime) || 0;
  renderCheckpointButton(
    btnPrevCheckpoint,
    "prev",
    findCheckpoint(-1, t),
    "ไปจุดก่อนหน้า",
    "ไม่มีจุดก่อนหน้า",
  );
  renderCheckpointButton(
    btnNextCheckpoint,
    "next",
    findCheckpoint(1, t),
    "ไปจุดถัดไป",
    "ไม่มีจุดถัดไป",
  );
}

function rebuildCheckpoints() {
  checkpoints = buildCheckpoints();
  checkpointTitles = { prev: "", next: "" };
  updateCheckpointButtons();
}

function startCheckpoints() {
  btnPrevCheckpoint.hidden = false;
  btnNextCheckpoint.hidden = false;
  rebuildCheckpoints();
}

/** ซ่อนปุ่ม — ถ้า focus อยู่บนปุ่ม ย้ายกลับไปปุ่มเล่น/หยุด กัน focus ค้างบนปุ่มที่ซ่อนแล้ว */
function resetCheckpoints({ restoreFocus = true } = {}) {
  checkpoints = [];
  checkpointTitles = { prev: "", next: "" };
  const active = document.activeElement;
  if (restoreFocus && (active === btnPrevCheckpoint || active === btnNextCheckpoint))
    focusTVElement(btnPlayPause);
  btnPrevCheckpoint.hidden = true;
  btnNextCheckpoint.hidden = true;
}

/**
 * จุด "จบเรื่อง": seek ไปท้ายไฟล์ตอน pause อยู่จะไม่เกิด ended
 * → สั่งเล่นก่อน ให้ onended พาไป Up Next (หรือปิด player ถ้าเป็นตอนสุดท้าย) เหมือนดูจบเอง
 * ล้าง countdown ของ Up Next รอบก่อน (จบแล้วกดย้อนแล้วกดจบซ้ำ) กัน interval เก่าค้างเล่นตอนถัดไปซ้ำทุกวินาที
 */
function jumpToCheckpoint(direction) {
  showPlayerUI();
  if (!checkpoints.length || playerVideo.readyState < 1) return;
  const target = findCheckpoint(direction, Number(playerVideo.currentTime) || 0);
  if (!target) {
    if (skipSegmentBtn.classList.contains("hidden"))
      showSkipNotice(direction > 0 ? "ไม่มีจุดถัดไป" : "ไม่มีจุดก่อนหน้า");
    return;
  }
  if (target.end) {
    cancelUpnext();
    if (playerVideo.paused) playerVideo.play().catch(() => {});
    playerVideo.currentTime = playerVideo.duration;
    return;
  }
  if (target.segment) suppressedSkipSegments.add(target.segment);
  skipSelfSeekAt = Date.now();
  playerVideo.currentTime = target.time;
  if (!target.segment || target.segment !== activeSkipSegment)
    showSkipNotice(checkpointText(target));
  updateCheckpointButtons();
}

btnPrevCheckpoint.addEventListener("click", (e) => {
  e.stopPropagation();
  jumpToCheckpoint(-1);
});

btnNextCheckpoint.addEventListener("click", (e) => {
  e.stopPropagation();
  jumpToCheckpoint(1);
});

/** ความยาวไฟล์มาทีหลัง startSkipSegments → คำนวณจุดใหม่ (ตัดจุดท้ายไฟล์) */
playerVideo.addEventListener("durationchange", () => {
  if (skipSegments.length) rebuildCheckpoints();
});

/** ผู้ใช้ seek ถอยกลับเข้าช่วงข้ามเอง = ตั้งใจดู → ไม่ข้ามอัตโนมัติซ้ำในช่วงนั้น */
playerVideo.addEventListener("seeking", () => {
  if (skipSelfSeekAt && Date.now() - skipSelfSeekAt < 1000) {
    skipSelfSeekAt = 0;
    return;
  }
  const t = Number(playerVideo.currentTime) || 0;
  if (t >= lastPlaybackPos) return;
  const seg = skipSegments.find((s) => t >= s.start && t < s.end);
  if (seg) suppressedSkipSegments.add(seg);
});

/* ===== Auto-next (Up Next toast) ===== */
function scheduleNext() {
  const target = resolveAdjacentEpisode(1);
  if (!target || upnextCancelled) {
    closePlayer();
    return;
  }

  const next =
    target.type === "local"
      ? currentStations[target.index]
      : crossSeasonQueue[target.queueIndex]?.station;
  const nextLabelIndex =
    target.type === "local"
      ? target.index + 1
      : (crossSeasonQueue[target.queueIndex]?.localIndex ?? 0) + 1;
  const nextSeasonTitle =
    target.type === "local"
      ? currentSeasonTitle || "Season"
      : crossSeasonQueue[target.queueIndex]?.seasonTitle ||
        currentSeasonTitle ||
        "Season";
  if (!next) {
    closePlayer();
    return;
  }

  upnextThumb.src = next.image || "";
  // AV: แสดงชื่อ + นักแสดง แทน season/episode format
  const nextActresses = next.meta?.actresses;
  const nextActressSub = Array.isArray(nextActresses)
    ? nextActresses.join(", ")
    : typeof nextActresses === "string"
      ? nextActresses
      : "";
  if (nextActressSub) {
    upnextTitle.innerHTML = `<span class="upnext-title-meta">${esc(next.name || "")}</span><span class="upnext-title-name">${esc(nextActressSub)}</span>`;
  } else {
    const upnextLabel = formatSeasonEpisodeMeta(
      nextSeasonTitle,
      next.name,
      nextLabelIndex,
    );
    upnextTitle.innerHTML = `<span class="upnext-title-meta">${esc(upnextLabel.meta)}</span><span class="upnext-title-name">${esc(upnextLabel.title || `ตอนที่ ${nextLabelIndex}`)}</span>`;
  }
  epPanel.classList.add("hidden");
  hideSkipButton();
  clearTimeout(skipNoticeTimer);
  skipNotice.classList.add("hidden");
  upnextToast.classList.remove("hidden");
  focusTVElement(upnextPlayBtn);

  let secs = 5;
  upnextCountEl.textContent = secs;
  upnextBar.style.transition = "none";
  upnextBar.style.transform = "scaleX(1)";

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      upnextBar.style.transition = `transform ${secs}s linear`;
      upnextBar.style.transform = "scaleX(0)";
    });
  });

  upnextCountdown = setInterval(() => {
    secs--;
    upnextCountEl.textContent = secs;
    if (secs <= 0) {
      clearInterval(upnextCountdown);
      restoreFocusFromUpnext();
      upnextToast.classList.add("hidden");
      if (target.type === "local")
        playEpisode(target.index, inheritedRefererCache);
      else playEpisodeFromQueue(target.queueIndex);
    }
  }, 1000);

  upnextPlayBtn.onclick = () => {
    restoreFocusFromUpnext();
    cancelUpnext();
    if (target.type === "local")
      playEpisode(target.index, inheritedRefererCache);
    else playEpisodeFromQueue(target.queueIndex);
  };
  upnextCancelBtn.onclick = () => {
    upnextCancelled = true;
    restoreFocusFromUpnext();
    cancelUpnext();
  };
}

/**
 * ย้าย focus ออกจาก Up Next toast กลับไปปุ่มเล่น/หยุด ก่อน toast ถูกซ่อน
 * (ถ้า focus ค้างบนปุ่มที่ซ่อนแล้ว กดรีโมทครั้งถัดไปจะดูเหมือนไม่ตอบสนอง)
 */
function restoreFocusFromUpnext() {
  if (upnextToast.contains(document.activeElement)) {
    focusTVElement(btnPlayPause);
  }
}

function cancelUpnext() {
  clearInterval(upnextCountdown);
  upnextToast.classList.add("hidden");
}

/**
 * หลังปิด player ให้ focus การ์ดตอนที่เล่นอยู่ล่าสุด (เล่นต่อเนื่องจากตอน 2 ถึง 5 → focus ตอน 5)
 * - อยู่ในรายการเดียวกับหน้าที่แสดง: เปลี่ยนช่วงตอน (chunk) ถ้าการ์ดไม่อยู่ในช่วงที่แสดง
 * - เล่นต่อข้าม season: เปิดหน้าตอนของ season นั้นแทน และแก้ navHistory ให้ย้อนกลับไปถูก season
 * - กรณีอื่น (หนังหลายภาค, AV, ไม่พบ) ใช้ focus ปกติ
 */
function focusEpisodeAfterClose(stations, index) {
  if (!stationsView || !Array.isArray(stations) || !stations[index]) return;
  if (!gridView.querySelector(".card[data-ep-index]")) return;
  const chunk = Math.floor(index / EPISODE_CHUNK_SIZE);
  const target = () =>
    gridView.querySelector(`.card[data-ep-index="${index}"]`);

  if (stationsView.stations === stations) {
    if (!target())
      renderStations(
        stations,
        stationsView.referer,
        stationsView.sectionTitle,
        chunk,
      );
    pendingGridFocus = target;
    return;
  }

  const seasonEntry = navHistory[navHistory.length - 1];
  const seriesEntry = navHistory[navHistory.length - 2];
  const shownInSeason = seasonEntry?.node?.groups?.some(
    (lang) => lang?.stations === stationsView.stations,
  );
  if (!shownInSeason || !Array.isArray(seriesEntry?.node?.groups)) return;
  const season = seriesEntry.node.groups.find(
    (s) =>
      Array.isArray(s?.groups) && s.groups.some((l) => l?.stations === stations),
  );
  if (!season) return;
  const lang = season.groups.find((l) => l?.stations === stations);

  navHistory[navHistory.length - 1] = {
    ...seasonEntry,
    node: { groups: season.groups, referer: null },
    title: groupNavTitle(season),
    url: null,
    page: 0,
    focusIdx: -1,
    focusName: lang.name || lang.info || "",
  };
  seriesEntry.focusName = season.name || season.info || "";
  pendingGridFocus = target;
  renderNode(lang, groupNavTitle(lang), { chunk });
}

function closePlayer() {
  const lastStations = moviePartMode ? null : currentStations;
  const lastIndex = currentIndex;
  playEpisodeEpoch++;
  cancelUpnext();
  // Close PiP if open
  if (docPipWindow) {
    docPipWindow.close();
    docPipWindow = null;
  }
  if (document.pictureInPictureElement)
    document.exitPictureInPicture().catch(() => {});
  btnPip.classList.remove("active");
  const fsEl = getFullscreenElement();
  if (fsEl && playerOverlay.contains(fsEl)) {
    exitFullscreenNow();
  } else if (
    playerVideo.webkitDisplayingFullscreen &&
    typeof playerVideo.webkitExitFullscreen === "function"
  ) {
    try {
      playerVideo.webkitExitFullscreen();
    } catch (e) {}
  }
  destroyHls();
  currentMediaKey = "";
  playingStationList = null;
  hidePlayerNotice();
  hidePlayerLoading();
  playerVideo.pause();
  playerVideo.src = "";
  playerVideo.onended = null;
  playerOverlay.classList.add("hidden");
  playerOverlay.classList.remove("show-ui");
  hideSeekOnlyUI();
  resetSkipSegments({ restoreFocus: false });
  clearTimeout(idleTimer);
  cancelSideTap();
  stopHoldSpeed();
  mouseOverPlayerControls = false;
  document.body.style.overflow = "";
  crossSeasonQueue = [];
  crossSeasonIndex = -1;
  crossSeasonSeasons = [];
  shuffleTrail = [];
  shuffleTrailPos = -1;
  shufflePlayed = new Set();
  playerBaseStations = [];
  epPanelSeasonFilter = "";
  seekPreviewCues = null;
  seekPreviewSpriteUrl = "";
  seekPreview.classList.add("hidden");
  currentSeasonTitle = "";
  playerSectionTitle = "";
  moviePartMode = false;
  moviePartQueueTrack = "";
  moviePartLoadToken++;
  moviePartCache = {};
  focusEpisodeAfterClose(lastStations, lastIndex);
  queueFocusRefresh();
}

function destroyHls() {
  if (hls) {
    hls.destroy();
    hls = null;
  }
  clearNativeTrackPref();
  resetQualityUI();
}

/**
 * ชนิด track ของ station ที่กำลังเล่น — ใช้เลือก audio/subtitle ใน stream ที่มีหลาย track
 * (เช่น zmdb: asset เดียวมีเสียงไทย + อังกฤษ + subtitle หลายภาษา)
 * movie: station.name คือชื่อ track | series: ชื่อ track คือ playerSectionTitle
 * @returns {"sub"|"dub"|null} sub = เสียงต้นฉบับ + ซับไทย, dub = เสียงไทย ปิดซับ, null = ไม่แตะ
 */
function getStationTrackMode(station) {
  const name = String(station?.name || "").trim();
  const label = TRACK_LABEL_RE.test(name)
    ? name
    : String(playerSectionTitle || "").trim();
  if (/^ซับ/.test(label)) return "sub";
  if (/^พากย์/.test(label)) return "dub";
  return null;
}

function isThaiMediaTrack(lang, name) {
  return (
    /^(th|tha)(-|_|$)/i.test(String(lang || "")) ||
    /ไทย|thai/i.test(String(name || ""))
  );
}

/** index ของ audio ที่ควรเล่น ({lang,name}[]) — -1 = ไม่เปลี่ยน */
function pickAudioTrackIndex(tracks, mode) {
  const thai = tracks.map((t) => isThaiMediaTrack(t.lang, t.name));
  if (mode === "dub") return thai.indexOf(true);
  const english = tracks.findIndex(
    (t, i) => !thai[i] && /^en/i.test(String(t.lang || "")),
  );
  return english >= 0 ? english : thai.indexOf(false);
}

function applyHlsAudioPref(mode) {
  const tracks = hls?.audioTracks || [];
  if (!mode || tracks.length < 2) return;
  const idx = pickAudioTrackIndex(tracks, mode);
  if (idx >= 0 && hls.audioTrack !== idx) hls.audioTrack = idx;
}

function applyHlsSubtitlePref(mode) {
  const tracks = hls?.subtitleTracks || [];
  if (!mode || !tracks.length) return;
  const idx =
    mode === "sub"
      ? tracks.findIndex((t) => isThaiMediaTrack(t.lang, t.name))
      : -1;
  hls.subtitleDisplay = idx >= 0;
  if (hls.subtitleTrack !== idx) hls.subtitleTrack = idx;
}

let nativeTrackPrefCleanup = null;

/**
 * ตัวระบุไฟล์ของ stream URL (แกะ url= ของ worker proxy ออกก่อน)
 * zmdb: token ใน URL เปลี่ยนได้ทุกครั้งที่ resolve → ใช้ asset id แทน
 */
function mediaKeyOf(url) {
  let raw = String(url || "");
  try {
    const inner = new URL(raw).searchParams.get("url");
    if (inner) raw = inner;
  } catch (_) {}
  const zmdb = /zmdb\.net\/hls\/([a-f0-9]{24})\//i.exec(raw);
  return zmdb ? `zmdb:${zmdb[1]}` : raw;
}

/** สลับ audio/subtitle ของไฟล์ที่เล่นอยู่ โดยไม่โหลดใหม่ — false = ไฟล์นี้ไม่มี track ให้สลับ */
function switchTracksInPlace(mode) {
  if (hls) {
    const hasTracks =
      (hls.audioTracks || []).length > 1 ||
      (hls.subtitleTracks || []).length > 0;
    if (!hasTracks) return false;
    activeTrackMode = mode;
    applyHlsAudioPref(mode);
    applyHlsSubtitlePref(mode);
    return true;
  }
  if (!playerVideo.currentSrc || playerVideo.error) return false;
  const audio = playerVideo.audioTracks;
  const text = playerVideo.textTracks;
  if (!((audio && audio.length > 1) || (text && text.length > 0))) return false;
  activeTrackMode = mode;
  bindNativeTrackPref(mode);
  return true;
}

function clearNativeTrackPref() {
  if (nativeTrackPrefCleanup) nativeTrackPrefCleanup();
  nativeTrackPrefCleanup = null;
}

/** native HLS (Safari): เลือก audio/subtitle ตาม mode ทุกครั้งที่ track โผล่ระหว่างโหลด */
function bindNativeTrackPref(mode) {
  clearNativeTrackPref();
  if (!mode) return;
  const apply = () => {
    const audio = playerVideo.audioTracks;
    if (audio && audio.length > 1) {
      const list = Array.from(audio, (a) => ({
        lang: a.language,
        name: a.label,
      }));
      const idx = pickAudioTrackIndex(list, mode);
      if (idx >= 0 && !audio[idx].enabled) {
        for (let i = 0; i < audio.length; i++) audio[i].enabled = i === idx;
      }
    }
    const text = playerVideo.textTracks;
    if (!text) return;
    let shown = false;
    for (let i = 0; i < text.length; i++) {
      const t = text[i];
      if (t.kind !== "subtitles" && t.kind !== "captions") continue;
      const want =
        mode === "sub" && !shown && isThaiMediaTrack(t.language, t.label);
      if (want) shown = true;
      const nextMode = want ? "showing" : "disabled";
      if (t.mode !== nextMode) t.mode = nextMode;
    }
  };
  const lists = [playerVideo.audioTracks, playerVideo.textTracks].filter(
    (l) => l && typeof l.addEventListener === "function",
  );
  lists.forEach((l) => l.addEventListener("addtrack", apply));
  playerVideo.addEventListener("loadedmetadata", apply);
  nativeTrackPrefCleanup = () => {
    lists.forEach((l) => l.removeEventListener("addtrack", apply));
    playerVideo.removeEventListener("loadedmetadata", apply);
  };
  apply();
}

playerBack.addEventListener("click", closePlayer);

/* ===== Player loading spinner ===== */
/** มีภาพของ video ปัจจุบันแล้วหรือยัง — ยังไม่มี = โลโก้กระพริบแทนวงหมุน */
let playerHasFrame = false;

/** newSource = เริ่มโหลด video ใหม่ (event listener ส่ง Event มา จึงเช็ค === true) */
function showPlayerLoading(newSource) {
  if (newSource === true) playerHasFrame = false;
  playerLoading.classList.toggle("initial", !playerHasFrame);
  playerLoading.classList.remove("hidden");
}
function hidePlayerLoading() {
  playerLoading.classList.add("hidden");
}

playerVideo.addEventListener("loadstart", () => showPlayerLoading(true));
playerVideo.addEventListener("loadeddata", () => {
  playerHasFrame = true;
});
playerVideo.addEventListener("waiting", showPlayerLoading);
playerVideo.addEventListener("seeking", showPlayerLoading);
playerVideo.addEventListener("canplay", hidePlayerLoading);
playerVideo.addEventListener("playing", hidePlayerLoading);
playerVideo.addEventListener("seeked", hidePlayerLoading);
playerVideo.addEventListener("error", hidePlayerLoading);

/* ===== UI state helpers ===== */
function showLoading() {
  loading.classList.remove("hidden");
  errorView.classList.add("hidden");
  gridView.classList.add("hidden");
}

function showGrid() {
  hideAppSplash();
  loading.classList.add("hidden");
  errorView.classList.add("hidden");
  gridView.classList.remove("hidden");
  queueFocusRefresh();
}

function showError(msg) {
  hideAppSplash();
  pendingGridFocus = null;
  loading.classList.add("hidden");
  gridView.classList.add("hidden");
  errorMsg.textContent = msg;
  errorView.classList.remove("hidden");
}

/* ===== Splash + pull-to-refresh (standalone / เปิดจาก home screen) ===== */
/** splash ค้างได้นานสุดเท่านี้ (ms) กันกรณีโหลดค้างไม่ถึง showGrid/showError */
const APP_SPLASH_MAX_MS = 10000;

/** ซ่อน splash ตอนหน้าแรกโหลดเสร็จ (fade แล้วลบ element) — เรียกซ้ำได้ ทำงานครั้งเดียว */
function hideAppSplash() {
  if (!appSplash || appSplash.classList.contains("fade-out")) return;
  appSplash.classList.add("fade-out");
  setTimeout(() => appSplash.remove(), 300);
}
setTimeout(hideAppSplash, APP_SPLASH_MAX_MS);

/** เปิดจากไอคอน home screen (iOS: navigator.standalone, อื่นๆ: display-mode) */
const IS_STANDALONE =
  window.navigator.standalone === true ||
  (typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches);

/** ระยะดึง (หลังหักแรงต้าน, px) ที่ปล่อยแล้ว reload */
const PTR_THRESHOLD = 64;
/** เส้นกำกับของแรงต้านแบบยางยืด — ระยะที่เนื้อหาเลื่อนเข้าใกล้แต่ไม่ถึง (px) */
const PTR_MAX = 150;
/** ความชันช่วงแรกของแรงต้าน (ระยะเลื่อนต่อระยะนิ้ว) */
const PTR_RESISTANCE = 0.9;
/** นิ้วต้องลากเท่านี้ก่อนจะนับเป็นการดึงรีเฟรช (px) */
const PTR_SLOP = 10;
/** เวลาที่ spinner ค้างให้เห็นก่อนเริ่ม fade (ms) */
const PTR_HOLD_MS = 450;
/** เวลา fade เนื้อหาก่อน reload (ms) */
const PTR_FADE_MS = 150;
/** ระยะเด้งกลับ ต้องตรงกับ --ptr-release-ms ใน style.css (ms) */
const PTR_RELEASE_MS = 280;
/** เส้นรอบวงของ .ptr-arc (r = 15) */
const PTR_ARC_LEN = 2 * Math.PI * 15;
const PTR_REDUCED_MOTION =
  typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null;
let _ptrStart = null;
let _ptrActive = false;
let _ptrOrigin = 0;
let _ptrDist = 0;
let _ptrFrame = 0;
let _ptrCleanupTimer = null;

/** ไม่ให้ดึงรีเฟรชตอน player / ผลค้นหา / dropdown filter เปิดอยู่ หรือแตะบนช่องกรอก */
function isPullToRefreshBlocked(target) {
  return (
    !playerOverlay.classList.contains("hidden") ||
    !searchResults.classList.contains("hidden") ||
    !!document.querySelector(".av-filter-dropdown:not(.hidden)") ||
    !!(target.closest && target.closest("input, textarea, select"))
  );
}

function ptrReducedMotion() {
  return !!(PTR_REDUCED_MOTION && PTR_REDUCED_MOTION.matches);
}

/** แรงต้านแบบยางยืด: ช่วงแรกตามนิ้วเกือบ 1:1 แล้วหนืดขึ้นเรื่อยๆ เข้าใกล้ PTR_MAX */
function ptrRubberBand(raw) {
  if (raw <= 0) return 0;
  return PTR_MAX * (1 - 1 / ((raw * PTR_RESISTANCE) / PTR_MAX + 1));
}

/** วางตัวบอกสถานะ (และเนื้อหา ถ้าไม่ได้เปิด reduced motion) ที่ระยะ dist */
function placePull(dist) {
  const reduced = ptrReducedMotion();
  const indicatorY = reduced ? PTR_THRESHOLD - 48 : dist - 48;
  ptrIndicator.style.transform = `translateY(${indicatorY}px)`;
  appMain.style.transform = reduced ? "" : `translate3d(0, ${dist}px, 0)`;
}

/** วาดตัวบอกสถานะตามระยะดึง: เส้นรอบวงเต็มเมื่อถึง threshold */
function renderPullIndicator(dist) {
  const progress = Math.min(1, dist / PTR_THRESHOLD);
  placePull(dist);
  ptrIndicator.style.opacity = String(Math.min(1, progress * 1.5));
  ptrArc.style.strokeDashoffset = String(PTR_ARC_LEN * (1 - progress));
  ptrRing.style.transform = ptrReducedMotion() ? "" : `rotate(${progress * 180}deg)`;
  const ready = dist >= PTR_THRESHOLD;
  if (ready && !ptrIndicator.classList.contains("ready") && navigator.vibrate) {
    try {
      navigator.vibrate(10);
    } catch {}
  }
  ptrIndicator.classList.toggle("ready", ready);
}

function schedulePullRender() {
  if (_ptrFrame) return;
  _ptrFrame = requestAnimationFrame(() => {
    _ptrFrame = 0;
    if (_ptrActive) renderPullIndicator(_ptrDist);
  });
}

function cancelPullFrame() {
  if (_ptrFrame) cancelAnimationFrame(_ptrFrame);
  _ptrFrame = 0;
}

/** ปล่อยนิ้วไม่ถึงระยะ → เด้งตัวบอกสถานะและเนื้อหากลับ แล้วล้าง inline style เมื่อเด้งเสร็จ */
function resetPullIndicator() {
  cancelPullFrame();
  document.body.classList.remove("ptr-pulling");
  ptrIndicator.classList.remove("pulling", "ready");
  ptrIndicator.style.transform = "";
  ptrIndicator.style.opacity = "";
  appMain.style.transform = "";
  clearTimeout(_ptrCleanupTimer);
  _ptrCleanupTimer = setTimeout(() => {
    ptrRing.style.transform = "";
    ptrArc.style.strokeDashoffset = "";
  }, PTR_RELEASE_MS);
}

/** ปล่อยนิ้วเกินระยะ → เนื้อหาค้างที่ threshold, spinner หมุนให้เห็นก่อน แล้ว fade ลงก่อน reload */
function startPullRefresh() {
  cancelPullFrame();
  clearTimeout(_ptrCleanupTimer);
  document.body.classList.remove("ptr-pulling");
  document.body.classList.add("ptr-settling");
  ptrIndicator.classList.remove("pulling", "ready");
  ptrIndicator.classList.add("refreshing");
  ptrRing.style.transform = "";
  ptrArc.style.strokeDashoffset = "";
  ptrIndicator.style.opacity = "1";
  placePull(PTR_THRESHOLD);
  setTimeout(() => {
    appMain.classList.add("ptr-leaving");
    setTimeout(() => location.reload(), PTR_FADE_MS);
  }, PTR_HOLD_MS);
}

if (IS_STANDALONE) {
  document.addEventListener(
    "touchstart",
    (e) => {
      if (_ptrActive) resetPullIndicator();
      _ptrStart = null;
      _ptrActive = false;
      _ptrDist = 0;
      if (
        e.touches.length !== 1 ||
        window.scrollY > 0 ||
        ptrIndicator.classList.contains("refreshing") ||
        isPullToRefreshBlocked(e.target)
      )
        return;
      _ptrStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    },
    { passive: true },
  );

  document.addEventListener(
    "touchmove",
    (e) => {
      if (!_ptrStart || e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - _ptrStart.x;
      const dy = e.touches[0].clientY - _ptrStart.y;
      if (!_ptrActive) {
        if (dy < -PTR_SLOP || (Math.abs(dx) > PTR_SLOP && Math.abs(dx) > Math.abs(dy))) {
          _ptrStart = null;
          return;
        }
        if (dy < PTR_SLOP || Math.abs(dy) < Math.abs(dx) * 1.5 || window.scrollY > 0)
          return;
        _ptrActive = true;
        _ptrOrigin = dy;
        clearTimeout(_ptrCleanupTimer);
        document.body.classList.add("ptr-pulling");
        ptrIndicator.classList.add("pulling");
      }
      if (e.cancelable) e.preventDefault();
      _ptrDist = ptrRubberBand(dy - _ptrOrigin);
      schedulePullRender();
    },
    { passive: false },
  );

  const endPull = (e) => {
    const wasActive = _ptrActive;
    _ptrStart = null;
    _ptrActive = false;
    if (!wasActive) return;
    if (e.type === "touchend" && ptrIndicator.classList.contains("ready")) {
      startPullRefresh();
      return;
    }
    resetPullIndicator();
  };
  document.addEventListener("touchend", endPull, { passive: true });
  document.addEventListener("touchcancel", endPull, { passive: true });
}

/* ===== Util ===== */
function esc(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
