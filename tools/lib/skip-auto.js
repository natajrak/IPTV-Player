/**
 * ตรวจ OP/ED/intro อัตโนมัติหลัง fetch (ใช้โดย server.js) — รัน tools/skip-audit.py เบื้องหลังทีละงาน
 *
 * - เฉพาะ tab ใน SKIP_TABS และไม่ใช่ --update-meta
 * - ตอนที่ตรวจ = station ที่ยังไม่มี skip และ (URL ไม่อยู่ในไฟล์ก่อน fetch หรืออยู่ใน season/track ที่ fetch เขียน
 *   ตาม --season + --track; โหมดหลาย season ใช้เฉพาะ URL ใหม่) — ค่าที่ fetch ยกมาจากไฟล์เดิมไม่ถูกแตะ
 * - แยกงานตาม season: 1 season ของไฟล์มีงานตรวจได้ทีละงาน (fetch ที่เขียนหลาย season → หลายงาน ต่อคิวตามลำดับ season)
 * - เพดาน MAX_EPISODES_PER_SEASON ต่องาน นับตอนไม่ซ้ำ (พากย์/ซับตอนเดียวกันนับ 1): ตอน URL ใหม่ตรวจเสมอ
 *   ตอนเก่าที่ยังว่างรวมเข้ามาเฉพาะเมื่อรวมแล้วไม่เกินเพดาน; ตอนใหม่อย่างเดียวเกินเพดาน → ข้ามงาน (ใช้ skip-audit เอง)
 * - fetch ใหม่ของ season ที่มีงานค้าง (รอคิว / กำลัง report) → ยกเลิกงานเดิม รวมตอนเข้างานใหม่
 *   (งานที่อยู่ขั้น apply ปล่อยให้จบ; ตอนที่รอ quota worker แยกไว้)
 * - ตอนที่ตรวจแล้วไม่พบ op/ed/intro เลย → apply --mark-none เขียน skip {source: 'audit', segments: []} กันตรวจซ้ำ
 * - report ทุก track ของ season ที่มีตอนใหม่ (ให้ skip-audit เทียบพากย์/ซับได้) แล้ว apply --fill ทีละ track เฉพาะตอนใหม่
 *   timeout ของ report = max(REPORT_TIMEOUT_MS, จำนวน station ทั้ง season × REPORT_MS_PER_STATION) — โฮสต์ที่ไม่มี cache ใช้ถึง ~4 นาที/ตอน
 * - apply ไม่เริ่มระหว่างที่ fetch ไฟล์เดียวกันรันอยู่ และ fetch/save ไฟล์นั้นต้องรอ apply จบ (beginFetch / withFile)
 * - ค่าที่เติมได้ skip.source = 'audit' (CMS เขียนเป็น 'manual' เมื่อผู้ใช้กดบันทึก)
 * - ข้อความแจ้ง "ต้องดู" ของ skip-audit (notice / verdict review) ไม่ส่งถึง CMS (ผู้ใช้ 2026-11-07: ค่าที่แจ้งถูกอยู่แล้ว ไม่ต้องเตือน)
 *   ค่าที่มี notice นับเป็นเติม/แก้เวลาปกติ; ตอนที่ระบบไม่กล้าเติม (verdict review/missing) แสดงเป็นตอนที่ยังว่างในตารางตามเดิม
 * - ตอนใหม่ที่ report ตรวจไม่ได้ในขณะที่ CF worker ตอบ 429 (quota รายวันหมด) → แยกเฉพาะตอนนั้นไปตรวจหลัง quota reset (00:00 UTC)
 *   ไม่ลองซ้ำถี่ๆ เพราะจะกิน quota ที่ player ใช้เล่น (skip-audit ดึงตรงจากเครื่องได้หลาย host จึงดูจากผล report ไม่เดาจาก URL)
 * - ตอนที่ report ตรวจไม่ได้เพราะหมดเวลา (error มี "timed out" — ffmpeg/เครือข่ายช้าชั่วคราว) → แยกเฉพาะตอนนั้นไปตรวจซ้ำเอง
 *   หลัง TIMEOUT_RETRY_DELAY_MS ไม่เกิน MAX_TIMEOUT_RETRIES รอบ (นับที่ job.timeoutRetries) ครบแล้วยังไม่ได้ → แสดงเป็นตรวจไม่ได้ตามเดิม
 *   quota หมดพร้อมกัน → ใช้ทางรอ quota reset (ไม่นับรอบ timeout เพิ่ม)
 * - งานรอที่แยกออกมา (job.deferred) ตรวจแค่บางตอน → ผลรวมเข้าผลเดิมของ season แม้เป็นงานตรวจใหม่ (ไม่แทนผลของตอนอื่นที่งานแรกบันทึกไว้)
 *   งานที่รวม/แทนงาน deferred ยังเป็น deferred เว้นแต่มีงานตรวจใหม่ทั้ง season (recheck ที่ไม่ deferred) รวมอยู่ด้วย
 * - คิว + ประวัติเก็บใน tools/.skip-audit-cache/auto/queue.json — restart server แล้วงานไม่หาย
 * - status() เทียบรายการ ตรวจไม่ได้/ไม่พบ กับไฟล์ปัจจุบัน → ติด resolved เมื่อผู้ใช้จัดการแล้ว (กรอกช่วง / ยืนยันว่าไม่มี)
 * - recheck(file, season) = ผู้ใช้สั่งตรวจใหม่ทั้ง season จาก CMS (ไม่ต้อง fetch): ทุกตอนที่มี URL ยกเว้นตอนที่ผู้ใช้ยืนยันว่า
 *   ไม่มีช่วงข้ามเลย (manual + segments ว่าง) และตอนที่ผู้ใช้บันทึกเองใน CMS (skip.edited);
 *   apply เพิ่ม --fix แก้เวลาช่วงเดิมที่คลาดเกิน tolerance (ทุก source ยกเว้น edited)
 *   ไม่มีเพดานตอน, ไม่ขึ้นกับสวิตช์เปิด/ปิดตรวจอัตโนมัติ
 *   ผลล่าสุดต่อ season เก็บใน tools/.skip-audit-cache/auto/rechecked.json (CMS แสดงความคืบหน้า)
 * - งานตรวจอัตโนมัติปกติที่ตรวจครบทุกตอนของ season (เช่นเพิ่มเรื่องใหม่) บันทึกผลเหมือนตรวจใหม่;
 *   ตรวจเฉพาะบางตอน → รวมเข้าผลเดิมของ season (ถ้ามี) — ตอนเปิด server เติมผลจากประวัติงานที่ยังไม่ได้บันทึก
 * - errors ในผลต่อ season นับสดจากไฟล์ปัจจุบัน (items ที่ค้าง) → ผู้ใช้แก้แล้วสีปุ่มใน CMS เปลี่ยนเอง
 *   (rechecked.json เก่าอาจมี review/items list 'review' ค้างอยู่ — ไม่ใช้แล้ว)
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { episodeLabelOf } = require('./skip-times');
const { TRACK_MAP, matchesSeasonName } = require('./utils');
const { resolvePlaylistFile } = require('./playlist-io');

const SKIP_TABS = new Set(['anime-series']);
const MAX_EPISODES_PER_SEASON = 30;
const MAX_ATTEMPTS = 3;
const MAX_TIMEOUT_RETRIES = 2;
const TIMEOUT_RETRY_DELAY_MS = 30 * 60 * 1000;
/** ข้อความ error ของตอนที่หมดเวลา เช่น subprocess.TimeoutExpired ของ ffmpeg ("timed out after 600 seconds") */
const TIMEOUT_ERROR_RE = /timed out/i;
const HISTORY_SIZE = 20;
const REPORT_TIMEOUT_MS = 30 * 60 * 1000;
const REPORT_MS_PER_STATION = 4 * 60 * 1000;
/** จำนวนตอนที่ skip-audit report ดึง/วิเคราะห์พร้อมกัน */
const REPORT_WORKERS = 6;
const APPLY_TIMEOUT_MS = 60 * 1000;
const WAIT_POLL_MS = 1000;
const IS_WINDOWS = process.platform === 'win32';
/** ที่ติดตั้ง ffmpeg ของ Homebrew (mac) — Windows ใช้ PATH ของระบบตามเดิม */
const EXTRA_PATH = IS_WINDOWS ? [] : ['/opt/homebrew/bin', '/usr/local/bin'];
const KIND_SEGMENT_TYPES = { op: ['op', 'mixed-op'], ed: ['ed', 'mixed-ed'], intro: ['intro'] };
const WORKER_ORIGIN = 'https://shy-haze-2452.natajrak-p.workers.dev';
const WORKER_RESET_DELAY_MS = 2 * 60 * 1000;

function argValue(args, flag) {
  const a = args.find((x) => typeof x === 'string' && x.startsWith(flag + '='));
  return a ? a.slice(flag.length + 1) : '';
}

/** season/track ที่ fetch ครั้งนี้เขียน — ต้องระบุ --season และ --track และไม่ใช่โหมดหลาย season (--multi-season/--season-map/--abs-episodes) ไม่งั้น null */
function targetTrackOf(args) {
  if (args.includes('--multi-season') || args.includes('--abs-episodes') || argValue(args, '--season-map')) return null;
  const seasonNum = parseInt(argValue(args, '--season'), 10);
  const trackArg = argValue(args, '--track');
  if (!Number.isFinite(seasonNum) || !trackArg) return null;
  return { season: seasonNum === 0 ? 'Specials' : `Season ${seasonNum}`, track: TRACK_MAP[trackArg] || trackArg };
}

function readPlaylist(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

function* walkStations(playlist) {
  for (const season of playlist?.groups || []) {
    for (const track of season.groups || []) {
      const stations = track.stations || [];
      for (let idx = 0; idx < stations.length; idx++) {
        yield { season, track, trackName: `${season.name}/${track.name}`, idx, station: stations[idx] };
      }
    }
  }
}

/** trackName `${season}/${track}` → ชื่อ season (ชื่อ track ไม่มี "/") */
const seasonOfTrack = (trackName) => trackName.slice(0, trackName.lastIndexOf('/'));

/** Map<trackName, Set<label>> → Map<season, Map<trackName, Set<label>>> */
function splitBySeason(byTrack) {
  const out = new Map();
  for (const [track, labels] of byTrack) {
    const season = seasonOfTrack(track);
    if (!out.has(season)) out.set(season, new Map());
    out.get(season).set(track, labels);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** เวลาที่ quota ของ CF worker reset ครั้งถัดไป (00:00 UTC) + เผื่อ */
function nextWorkerReset(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) + WORKER_RESET_DELAY_MS;
}

async function workerQuotaExceeded() {
  try {
    const res = await fetch(`${WORKER_ORIGIN}/`, { signal: AbortSignal.timeout(15000) });
    return res.status === 429;
  } catch {
    return false;
  }
}

const toBangkokTime = (ms) => new Date(ms).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' });

/**
 * @param {object} opts
 * @param {string} opts.root        root ของ repo
 * @param {(tab: string) => string|null} opts.playlistDirOf  tab → โฟลเดอร์ playlist (relative กับ root)
 */
function createSkipAuto({ root, playlistDirOf }) {
  const toolsDir = path.join(root, 'tools');
  const python = IS_WINDOWS
    ? path.join(toolsDir, '.venv-skip', 'Scripts', 'python.exe')
    : path.join(toolsDir, '.venv-skip', 'bin', 'python');
  const script = path.join(toolsDir, 'skip-audit.py');
  const workDir = path.join(toolsDir, '.skip-audit-cache', 'auto');
  const logPath = path.join(toolsDir, '.skip-audit-cache', 'auto-jobs.log');
  const configPath = path.join(workDir, 'config.json');
  const queuePath = path.join(workDir, 'queue.json');
  const recheckedPath = path.join(workDir, 'rechecked.json');

  const fetching = new Map();
  const locked = new Set();
  const queue = [];
  const history = [];
  let running = null;
  let activeProc = null;
  let seq = 0;

  let enabled = true;
  try {
    enabled = JSON.parse(fs.readFileSync(configPath, 'utf-8')).enabled !== false;
  } catch {}

  /**
   * ผลตรวจล่าสุดต่อ season: `${fileRel}|${season}` → { at, status, filled, fixed, none, errors, message, items }
   * items = รายการตรวจไม่ได้ที่ยังค้างตอนบันทึก ({ list: 'errors', track, label, kind })
   */
  let rechecked = {};
  try {
    rechecked = JSON.parse(fs.readFileSync(recheckedPath, 'utf-8')) || {};
  } catch {}

  const available = () => fs.existsSync(python) && fs.existsSync(script);
  const rel = (file) => path.relative(root, file).split(path.sep).join('/');

  /** งานตรวจครบทุกตอน (ที่มี URL) ของ season ในไฟล์ปัจจุบันหรือไม่ */
  function coversSeason(job) {
    const playlist = readPlaylist(job.file);
    if (!playlist) return false;
    let any = false;
    for (const { season, trackName, idx, station } of walkStations(playlist)) {
      if (`${season.name}` !== job.season || !station.url) continue;
      any = true;
      if (!job.tracks.get(trackName)?.has(episodeLabelOf(station) || `#${idx}`)) return false;
    }
    return any;
  }

  /** รายการตรวจไม่ได้ของงานที่ยังไม่ resolved (เทียบไฟล์ตอนนี้) */
  function pendingItems(job) {
    const index = stationIndex(job.file);
    return job.errors.filter((it) => !resolutionOf(index, it))
      .map(({ track, label, kind }) => ({ list: 'errors', track, label, kind }));
  }

  /**
   * บันทึกผลตรวจต่อ season — ตรวจใหม่ / งานปกติที่ครบทั้ง season แทนผลเดิม,
   * งานปกติบางตอนที่ done และงานรอที่แยกจากงานอื่น (deferred — ทุกสถานะ เก็บ status/message ล่าสุด) รวมเข้าผลเดิม
   * (ไม่มีผลเดิม = ตอนเก่ายังไม่ได้ตรวจ ไม่บันทึก)
   */
  function recordSeason(job) {
    if (job.season == null || (job.status === 'skipped' && !job.recheck)) return;
    const key = `${job.fileRel}|${job.season}`;
    const items = pendingItems(job);
    const count = (list) => items.filter((it) => it.list === list).length;
    const prev = rechecked[key];
    if ((job.recheck && !job.deferred) || coversSeason(job)) {
      rechecked[key] = {
        at: job.finishedAt,
        status: job.status,
        filled: job.filled.length,
        fixed: job.fixed.length,
        none: job.none.length,
        errors: count('errors'),
        message: job.message || '',
        items,
      };
    } else if (prev && (job.status === 'done' || job.deferred)) {
      const merged = [...(prev.items || []).filter((it) => !job.tracks.get(it.track)?.has(it.label)), ...items];
      rechecked[key] = {
        ...prev,
        at: job.finishedAt,
        filled: prev.filled + job.filled.length,
        fixed: (prev.fixed || 0) + job.fixed.length,
        none: prev.none + job.none.length,
        errors: prev.errors + count('errors'),
        ...(job.deferred ? { status: job.status, message: job.message || '' } : {}),
        items: prev.items ? merged : undefined,
      };
    } else {
      return;
    }
    saveRechecked();
  }

  function saveRechecked() {
    try {
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(`${recheckedPath}.tmp`, JSON.stringify(rechecked));
      fs.renameSync(`${recheckedPath}.tmp`, recheckedPath);
    } catch (err) {
      console.warn(`[skip-auto] บันทึกผลตรวจใหม่ไม่สำเร็จ: ${err.message}`);
    }
  }

  function log(line) {
    const text = `[${new Date().toISOString()}] ${line}\n`;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, text);
    } catch {}
    console.log(`[skip-auto] ${line}`);
  }

  function run(args, timeoutMs) {
    return new Promise((resolve) => {
      /** PYTHONUTF8: Windows ใช้ encoding ของ locale (cp1252/cp874) กับ stdout ที่ต่อ pipe — print ข้อความไทย/สัญลักษณ์แล้ว UnicodeEncodeError ทุกงาน */
      const env = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONUTF8: '1' };
      if (EXTRA_PATH.length) env.PATH = [...EXTRA_PATH, process.env.PATH || ''].join(path.delimiter);
      const proc = spawn(python, [script, ...args], { cwd: toolsDir, env });
      activeProc = proc;
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => killTree(proc), timeoutMs);
      proc.stdout.on('data', (c) => { stdout += c; });
      proc.stderr.on('data', (c) => { stderr += c; });
      const done = (result) => {
        clearTimeout(timer);
        if (activeProc === proc) activeProc = null;
        resolve(result);
      };
      proc.on('error', (err) => done({ code: -1, stdout, stderr: stderr + err.message }));
      proc.on('close', (code) => done({ code, stdout, stderr }));
    });
  }

  /** หยุด python พร้อม ffmpeg/ffprobe ที่มันเรียก — mac: pkill ลูกโดยตรง, Windows: taskkill ทั้ง tree */
  function killTree(proc) {
    try {
      if (IS_WINDOWS) spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F']);
      else spawnSync('pkill', ['-TERM', '-P', String(proc.pid)]);
    } catch {}
    try {
      proc.kill();
    } catch {}
  }

  const lastLine = (text) => String(text || '').trim().split('\n').pop() || '';

  async function waitNoFetch(file) {
    while ((fetching.get(file) || 0) > 0) await sleep(WAIT_POLL_MS);
  }

  /** จอง lock ทันทีในจังหวะเดียวกับที่เห็นว่าไม่มีใครใช้ไฟล์ (กัน fetch/save แทรกระหว่างเช็คกับจอง) */
  async function acquireLock(file) {
    for (;;) {
      if (!((fetching.get(file) || 0) > 0)) {
        locked.add(file);
        return;
      }
      await sleep(WAIT_POLL_MS);
    }
  }

  async function markBusy(file) {
    while (locked.has(file)) await sleep(100);
    fetching.set(file, (fetching.get(file) || 0) + 1);
  }

  function unmarkBusy(file) {
    const n = (fetching.get(file) || 1) - 1;
    if (n > 0) fetching.set(file, n);
    else fetching.delete(file);
  }

  const countEpisodes = (byTrack) => [...byTrack.values()].reduce((n, s) => n + s.size, 0);
  /** จำนวนตอนไม่ซ้ำ (label เดียวกันในหลาย track ของ season นับ 1) — ใช้เทียบเพดาน */
  const countUniqueEpisodes = (byTrack) => new Set([...byTrack.values()].flatMap((s) => [...s])).size;
  const sameScope = (job, file, season) => job.file === file && job.season === season;
  const scopeText = (job) => (job.season ? `${job.file} [${job.season}]` : job.file);

  /**
   * ตอนที่ยังไม่มี skip แยกตาม track: Map<trackName, Set<label>> (label เดียวกับที่ skip-audit apply --episodes ใช้)
   * - fresh: URL ใหม่ (ไม่อยู่ในไฟล์ก่อน fetch)
   * - old: URL เดิม แต่อยู่ใน season/track ที่ fetch เขียน
   */
  function findCandidates(playlist, knownUrls, target) {
    const fresh = new Map();
    const old = new Map();
    const inTarget = (season, track) => !!target && track.name === target.track && matchesSeasonName(season.name, target.season);
    for (const { season, track, trackName, idx, station } of walkStations(playlist)) {
      if (station.skip || !station.url) continue;
      const known = knownUrls.has(station.url);
      if (known && !inTarget(season, track)) continue;
      const bucket = known ? old : fresh;
      if (!bucket.has(trackName)) bucket.set(trackName, new Set());
      bucket.get(trackName).add(episodeLabelOf(station) || `#${idx}`);
    }
    return { fresh, old };
  }

  const mapToList = (m) => [...(m || new Map())].map(([t, labels]) => [t, [...labels]]);
  const listToMap = (list) => new Map((list || []).map(([t, labels]) => [t, new Set(labels)]));
  const toStored = (job) => ({ ...job, tracks: mapToList(job.tracks), fresh: mapToList(job.fresh), old: mapToList(job.old) });
  const fromStored = (job) => {
    const tracks = listToMap(job.tracks);
    return { ...job, tracks, fresh: job.fresh ? listToMap(job.fresh) : new Map(tracks), old: listToMap(job.old) };
  };

  /** season ของงานที่โหลดจากคิว — งานจากเวอร์ชันก่อนแยก season ไม่มีค่านี้: ใช้ season เดียวของ track ถ้ามี ไม่งั้น null (รันข้าม season แบบเดิม) */
  function storedSeason(job) {
    if (job.season !== undefined) return job.season;
    const seasons = new Set([...job.tracks.keys(), ...job.fresh.keys(), ...job.old.keys()].map(seasonOfTrack));
    return seasons.size === 1 ? [...seasons][0] : null;
  }

  /** เขียนคิว (รวมงานที่กำลังรัน — โหลดกลับมาเป็น queued) + ประวัติ ลงไฟล์ */
  function persist() {
    const data = {
      seq,
      queue: [running, ...queue].filter((j) => j && !j.cancelled).map(toStored),
      history: history.map(toStored),
    };
    try {
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(`${queuePath}.tmp`, JSON.stringify(data));
      fs.renameSync(`${queuePath}.tmp`, queuePath);
    } catch (err) {
      console.warn(`[skip-auto] บันทึกคิวไม่สำเร็จ: ${err.message}`);
    }
  }

  function restore() {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(queuePath, 'utf-8'));
    } catch {
      return;
    }
    seq = Number(data.seq) || 0;
    for (const job of (data.queue || []).map(fromStored)) {
      if (!fs.existsSync(job.file)) continue;
      queue.push({ none: [], fixed: [], recheck: false, timeoutRetries: 0, ...job, season: storedSeason(job), status: job.status === 'waiting' && job.notBefore ? 'waiting' : 'queued', phase: null });
    }
    history.push(...(data.history || []).slice(0, HISTORY_SIZE).map((j) => ({ none: [], fixed: [], ...fromStored(j) })));
  }

  /**
   * เติมผลต่อ season จากประวัติ (งานก่อนมีการบันทึกผลงานปกติ/items):
   * ผลเดิมที่ไม่มี items → เติมจากงานเดียวกันในประวัติ, งานปกติที่ตรวจครบทั้ง season แต่ยังไม่ได้บันทึก → บันทึก
   */
  function backfillRechecked() {
    let added = 0;
    for (const job of [...history].reverse()) {
      const stored = rechecked[`${job.fileRel}|${job.season}`];
      if (stored && !stored.items && stored.at === job.finishedAt) {
        stored.items = pendingItems(job);
        added++;
        continue;
      }
      if (job.recheck || job.season == null || !['done', 'failed'].includes(job.status) || !fs.existsSync(job.file)) continue;
      const prev = rechecked[`${job.fileRel}|${job.season}`];
      if (prev && Date.parse(prev.at) >= Date.parse(job.finishedAt)) continue;
      if (!coversSeason(job)) continue;
      recordSeason(job);
      added++;
    }
    if (added) {
      saveRechecked();
      log(`เติมผลตรวจต่อ season จากประวัติ ${added} season`);
    }
  }

  /** ผลต่อ season ที่ส่งให้ CMS — errors นับสดจาก items เทียบไฟล์ปัจจุบัน (ผลเก่าที่ไม่มี items ใช้ตัวเลขที่บันทึกไว้) */
  function publicRechecked() {
    const out = {};
    for (const [key, r] of Object.entries(rechecked)) {
      const { items, review, ...rest } = r;
      if (!items) {
        out[key] = rest;
        continue;
      }
      const index = stationIndex(path.join(root, key.slice(0, key.indexOf('|'))));
      out[key] = { ...rest, errors: items.filter((it) => it.list === 'errors' && !resolutionOf(index, it)).length };
    }
    return out;
  }

  /**
   * งานใหม่ของ season หนึ่งในไฟล์ — fresh/old คือตอนผู้สมัครของงาน (ตอน URL ใหม่ / ตอนเก่าที่ยังว่าง)
   * ส่วน tracks คือตอนที่จะตรวจจริงตาม planJob
   */
  function newJob(file, season, { fresh = new Map(), old = new Map(), ...extra } = {}) {
    const job = {
      id: ++seq,
      file,
      fileRel: rel(file),
      season,
      name: '',
      tracks: new Map(),
      fresh,
      old,
      recheck: false,
      deferred: false,
      status: 'queued',
      phase: null,
      attempts: 0,
      timeoutRetries: 0,
      message: '',
      filled: [],
      fixed: [],
      errors: [],
      none: [],
      applied: [],
      note: '',
      queuedAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      ...extra,
    };
    planJob(job);
    return job;
  }

  const mergeTracks = (target, tracks) => {
    for (const [track, labels] of tracks) {
      if (!target.has(track)) target.set(track, new Set());
      for (const l of labels) target.get(track).add(l);
    }
  };

  /** tracks ที่ไม่อยู่ใน covered */
  const subtractTracks = (tracks, covered) => {
    const out = new Map();
    for (const [track, labels] of tracks) {
      const rest = [...labels].filter((l) => !covered.get(track)?.has(l));
      if (rest.length) out.set(track, new Set(rest));
    }
    return out;
  };

  /** ตอนที่จะตรวจ = fresh ทั้งหมด + old ถ้ารวมแล้ว (นับตอนไม่ซ้ำ) ไม่เกินเพดาน (ไม่งั้นติด note ถ้า fresh เองไม่เกินเพดาน) */
  function planJob(job) {
    const oldOnly = subtractTracks(job.old, job.fresh);
    const tracks = new Map();
    mergeTracks(tracks, job.fresh);
    const withOld = new Map();
    mergeTracks(withOld, tracks);
    mergeTracks(withOld, oldOnly);
    job.note = '';
    if (countUniqueEpisodes(withOld) <= MAX_EPISODES_PER_SEASON) {
      mergeTracks(tracks, oldOnly);
    } else if (oldOnly.size && countUniqueEpisodes(tracks) <= MAX_EPISODES_PER_SEASON) {
      job.note = `ตอนเก่าที่ยังไม่มี OP/ED ${countUniqueEpisodes(oldOnly)} ตอน (${[...oldOnly.keys()].join(', ')}) รวมแล้วเกินเพดาน ${MAX_EPISODES_PER_SEASON} ตอนต่อ season — ตรวจเฉพาะตอนใหม่ (ตอนเก่าใช้ skip-audit เอง)`;
    }
    job.tracks = tracks;
  }

  /** ตอนใหม่ที่ report ตรวจไม่ได้ (episodes[].error) แยกตาม track — isMatch เลือกเฉพาะ error ที่ต้องการ */
  function failedEpisodes(job, report, isMatch = () => true) {
    const failed = new Map();
    for (const tr of report.tracks || []) {
      const labels = job.tracks.get(tr.track);
      if (!labels) continue;
      for (const row of tr.episodes || []) {
        const label = row.label || `#${row.idx}`;
        if (!row.error || !labels.has(label) || !isMatch(row.error)) continue;
        if (!failed.has(tr.track)) failed.set(tr.track, new Set());
        failed.get(tr.track).add(label);
      }
    }
    return failed;
  }

  /**
   * ย้ายตอนที่ตรวจไม่ได้ไปเป็นงานรอ (worker quota หมด → รอ quota reset, หมดเวลา → รอตรวจซ้ำ)
   * รวมกับงานรอของ season เดียวกัน (1 season มีงานรอได้งานเดียว) — เวลาเริ่มใช้ค่าที่ช้ากว่า (ข้อความของงานรอเปลี่ยนเฉพาะเมื่อเวลาเลื่อนออก),
   * รอบ timeout ใช้ค่าที่มากกว่า
   * @param {object} opts
   * @param {number} opts.notBefore       เวลา (ms) ที่เร็วที่สุดที่จะตรวจซ้ำ
   * @param {string} opts.reason          สาเหตุ (ขึ้นในข้อความของงาน)
   * @param {number} opts.timeoutRetries  รอบตรวจซ้ำหลัง timeout ที่งานรอนับถึงแล้ว
   */
  function deferEpisodes(job, failed, { notBefore, reason, timeoutRetries }) {
    job.tracks = subtractTracks(job.tracks, failed);
    job.fresh = subtractTracks(job.fresh, failed);
    job.old = subtractTracks(job.old, failed);
    const waiting = queue.find((j) => sameScope(j, job.file, job.season) && j.status === 'waiting');
    const at = Math.max(waiting?.notBefore || 0, notBefore);
    const message = `${reason} — เลื่อนไปตรวจ ${toBangkokTime(at)}`;
    if (waiting) {
      mergeTracks(waiting.fresh, failed);
      waiting.recheck = waiting.recheck || job.recheck;
      if (at > waiting.notBefore) {
        waiting.notBefore = at;
        waiting.message = message;
      }
      waiting.timeoutRetries = Math.max(waiting.timeoutRetries || 0, timeoutRetries);
      planJob(waiting);
    } else {
      queue.push(newJob(job.file, job.season, { fresh: failed, name: job.name, recheck: job.recheck, status: 'waiting', deferred: true, notBefore: at, message, timeoutRetries }));
    }
    log(`waiting ${scopeText(job)} — ${countEpisodes(failed)} ตอน — ${message}`);
    return `เลื่อน ${countEpisodes(failed)} ตอนที่ตรวจไม่ได้ไปตรวจ ${toBangkokTime(at)} — ${reason}`;
  }

  /**
   * แยกตอนที่ report ตรวจไม่ได้ไปเป็นงานรอ — คืนข้อความของงาน หรือ '' ถ้าไม่มีตอนที่ต้องเลื่อน
   * quota worker หมด → ทุกตอนที่ตรวจไม่ได้รอ quota reset; ไม่งั้นเฉพาะตอนที่หมดเวลา รอตรวจซ้ำจนครบ MAX_TIMEOUT_RETRIES รอบ
   */
  function deferFailures(job, report, quotaExceeded) {
    const retries = job.timeoutRetries || 0;
    if (quotaExceeded) {
      return deferEpisodes(job, failedEpisodes(job, report), { notBefore: nextWorkerReset(), reason: 'CF worker quota หมด (429)', timeoutRetries: retries });
    }
    const timedOut = failedEpisodes(job, report, (error) => TIMEOUT_ERROR_RE.test(error));
    if (!timedOut.size || retries >= MAX_TIMEOUT_RETRIES) return '';
    return deferEpisodes(job, timedOut, {
      notBefore: Date.now() + TIMEOUT_RETRY_DELAY_MS,
      reason: `โหลดสตรีมหมดเวลา (ตรวจซ้ำรอบ ${retries + 1}/${MAX_TIMEOUT_RETRIES})`,
      timeoutRetries: retries + 1,
    });
  }

  const indexCache = new Map();

  /** station ของไฟล์ตาม `${track}|${label}` (label ซ้ำใน track = null) — อ่านใหม่เมื่อ mtime/ขนาดไฟล์เปลี่ยน */
  function stationIndex(file) {
    let stamp;
    try {
      const st = fs.statSync(file);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
    const hit = indexCache.get(file);
    if (hit && hit.stamp === stamp) return hit.index;
    const index = new Map();
    for (const { trackName, idx, station } of walkStations(readPlaylist(file))) {
      const key = `${trackName}|${episodeLabelOf(station) || `#${idx}`}`;
      index.set(key, index.has(key) ? null : station);
    }
    indexCache.set(file, { stamp, index });
    return index;
  }

  /**
   * สถานะปัจจุบันในไฟล์ของรายการ ตรวจไม่ได้/ไม่พบ — null = ยังไม่ได้จัดการ
   * - มี kind: มีช่วงชนิดนั้นแล้ว → {start, end, type, source}; skip.none มีชนิดนั้น หรือ manual ที่ไม่มีช่วงเลย → {none: true}
   * - ไม่มี kind: ผู้ใช้บันทึกค่าตอนนั้นแล้ว (source manual) → {manual: true}
   */
  function resolutionOf(index, item) {
    const skip = index?.get(`${item.track}|${item.label}`)?.skip;
    if (!skip) return null;
    const segs = skip.segments || [];
    if (!item.kind) return skip.source === 'manual' ? { manual: true } : null;
    const seg = segs.find((x) => KIND_SEGMENT_TYPES[item.kind]?.includes(x.type));
    if (seg) return { start: seg.start, end: seg.end, type: seg.type, source: skip.source };
    if ((skip.none || []).includes(item.kind) || (skip.source === 'manual' && !segs.length)) return { none: true };
    return null;
  }

  /** publicJob + resolved ของรายการที่ต้องให้คนจัดการ (เทียบกับไฟล์ตอนนี้) */
  function publicJobWithResolution(job) {
    const out = publicJob(job);
    const index = stationIndex(job.file);
    const annotate = (items) => (items || []).map((it) => ({ ...it, resolved: resolutionOf(index, it) }));
    out.errors = annotate(out.errors);
    out.none = annotate(out.none);
    return out;
  }

  function publicJob(job) {
    const { tracks, file, applied, fresh, old, ...rest } = job;
    return {
      ...rest,
      tracks: [...tracks].map(([track, labels]) => ({ track, episodes: [...labels] })),
      newEpisodes: countEpisodes(tracks),
    };
  }

  function finish(job, status, message) {
    job.status = status;
    job.phase = null;
    job.message = message || job.message || '';
    job.finishedAt = new Date().toISOString();
    history.unshift(job);
    history.length = Math.min(history.length, HISTORY_SIZE);
    const detail = [
      `เติม ${job.filled.length}`,
      ...(job.recheck ? [`แก้เวลา ${job.fixed.length}`] : []),
      `ไม่พบ ${job.none.length}`,
      `ตรวจไม่ได้ ${job.errors.length}`,
    ].join(', ');
    log(`${status}${job.recheck ? ' (ตรวจใหม่)' : ''} ${scopeText(job)} — ${detail}${job.message ? ` — ${job.message}` : ''}${job.note ? ` — ${job.note}` : ''}`);
    for (const f of job.filled) log(`  fill   ${f.track} ตอน ${f.label} ${f.kind} ${f.start}-${f.end}` + (f.notice ? ` (${f.notice})` : ''));
    for (const f of job.fixed) log(`  fix    ${f.track} ตอน ${f.label} ${f.kind} ${f.old?.start}-${f.old?.end} → ${f.start}-${f.end}` + (f.notice ? ` (${f.notice})` : ''));
    for (const n of job.none) log(`  none   ${n.track} ตอน ${n.label}`);
    for (const e of job.errors) log(`  error  ${e.track} ตอน ${e.label} — ${e.error}`);
    recordSeason(job);
  }

  /**
   * สรุปผลของตอนใหม่จาก report + ผล apply (--json-out) ของทุกรอบ
   * (งานที่ requeue apply track เดิมซ้ำได้ → ผลซ้ำ จึงนับต่อ track|label|kind ครั้งเดียว)
   * notice ของ skip-audit เก็บติดรายการไว้ดูใน log เท่านั้น ไม่แยกเป็นรายการ "ต้องดู"
   */
  function summarize(job, report, applied) {
    const keyOf = (x) => `${x.track}|${x.label}|${x.kind}`;
    const filledKeys = new Set();
    for (const out of applied) {
      for (const c of out.changes || []) {
        const item = { track: c.track, label: c.label, kind: c.kind, start: c.start, end: c.end, notice: c.notice || undefined };
        if ((c.action !== 'fill' && c.action !== 'fix') || filledKeys.has(keyOf(item))) continue;
        filledKeys.add(keyOf(item));
        if (c.action === 'fill') job.filled.push(item);
        else job.fixed.push({ ...item, old: c.old });
      }
    }
    const noneKeys = new Set();
    for (const out of applied) {
      for (const m of out.marked || []) {
        const key = `${m.track}|${m.label}`;
        if (noneKeys.has(key)) continue;
        noneKeys.add(key);
        job.none.push({ track: m.track, label: m.label });
      }
    }
    for (const tr of report.tracks || []) {
      const labels = job.tracks.get(tr.track);
      if (!labels) continue;
      for (const row of tr.episodes || []) {
        const label = row.label || `#${row.idx}`;
        if (labels.has(label) && row.error) job.errors.push({ track: tr.track, label, error: row.error });
      }
    }
  }

  async function runJob(job) {
    job.status = 'running';
    job.startedAt = job.startedAt || new Date().toISOString();
    job.attempts++;
    if (!enabled && !job.recheck) return finish(job, 'skipped', 'ปิดการตรวจอัตโนมัติอยู่');
    if (!available()) return finish(job, 'skipped', 'ไม่พบ tools/.venv-skip หรือ skip-audit.py');
    const total = countUniqueEpisodes(job.tracks);
    if (!job.recheck && total > MAX_EPISODES_PER_SEASON) return finish(job, 'skipped', `ต้องตรวจ ${total} ตอน เกินเพดาน ${MAX_EPISODES_PER_SEASON} ตอนต่อ season — ตรวจด้วย skip-audit เอง`);

    job.phase = 'report';
    await waitNoFetch(job.file);
    if (job.cancelled) return;
    const playlist = readPlaylist(job.file);
    if (!playlist) return finish(job, 'failed', 'อ่านไฟล์ playlist ไม่ได้');
    job.name = playlist.name || job.name;
    const seasons = new Set();
    for (const { season, trackName } of walkStations(playlist)) if (job.tracks.has(trackName)) seasons.add(season.name);
    const reportTracks = new Set();
    let reportStations = 0;
    for (const { season, trackName } of walkStations(playlist)) {
      if (!seasons.has(season.name)) continue;
      reportTracks.add(trackName);
      reportStations++;
    }
    if (!reportTracks.size) return finish(job, 'done', 'ไม่มีตอนใหม่เหลือในไฟล์');
    const reportTimeout = Math.max(REPORT_TIMEOUT_MS, reportStations * REPORT_MS_PER_STATION);
    log(`start #${job.id}${job.recheck ? ' (ตรวจใหม่)' : ''} ${scopeText(job)} — ${total} ตอน (report ${reportStations} station, timeout ${Math.round(reportTimeout / 60000)} นาที)`);

    fs.mkdirSync(workDir, { recursive: true });
    const reportPath = path.join(workDir, `report-${job.id}.json`);
    const applyPaths = [];
    try {
      const rep = await run(['report', job.file, '--out', reportPath, '--workers', String(REPORT_WORKERS), '--tracks', ...reportTracks], reportTimeout);
      if (job.cancelled) return;
      if (rep.code !== 0 || !fs.existsSync(reportPath)) return finish(job, 'failed', `report ล้มเหลว (exit ${rep.code}): ${lastLine(rep.stderr)}`);
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
      const failed = failedEpisodes(job, report);
      const quotaExceeded = failed.size > 0 && (await workerQuotaExceeded());
      if (job.cancelled) return;
      job.message = deferFailures(job, report, quotaExceeded) || job.message;

      job.phase = 'apply';
      for (const [track, labels] of job.tracks) {
        if (!reportTracks.has(track)) continue;
        const outPath = path.join(workDir, `apply-${job.id}-${applyPaths.length}.json`);
        applyPaths.push(outPath);
        await acquireLock(job.file);
        let res;
        try {
          res = await run(
            ['apply', job.file, reportPath, '--fill', ...(job.recheck ? ['--fix'] : []), '--mark-none', '--source', 'audit', '--json-out', outPath, '--tracks', track, '--episodes', ...labels],
            APPLY_TIMEOUT_MS,
          );
        } finally {
          locked.delete(job.file);
        }
        if (res.code !== 0) {
          const reason = lastLine(res.stderr) || lastLine(res.stdout);
          if (/รัน report ใหม่/.test(reason) && job.attempts < MAX_ATTEMPTS) {
            requeue(job);
            return;
          }
          return finish(job, 'failed', `apply ล้มเหลว (exit ${res.code}): ${reason}`);
        }
        try {
          job.applied.push(JSON.parse(fs.readFileSync(outPath, 'utf-8')));
        } catch {
          return finish(job, 'failed', 'อ่านผล apply (--json-out) ไม่ได้');
        }
      }
      summarize(job, report, job.applied);
      finish(job, 'done');
    } finally {
      for (const p of [reportPath, ...applyPaths]) fs.rm(p, { force: true }, () => {});
    }
  }

  /**
   * ส่งงานกลับเข้าคิวหลัง apply เจอไฟล์เปลี่ยน — ถ้ามีงาน queued ของ season เดียวกันที่รับได้ไม่เกินเพดาน รวมเข้าไปแทน (1 season 1 งาน)
   */
  function requeue(job) {
    job.status = 'queued';
    job.phase = null;
    job.message = 'ไฟล์เปลี่ยนระหว่างตรวจ — รอตรวจใหม่';
    const other = queue.find((j) => sameScope(j, job.file, job.season) && j.status === 'queued');
    const merged = new Map();
    if (other) {
      mergeTracks(merged, other.tracks);
      mergeTracks(merged, job.tracks);
    }
    const uncapped = job.recheck || other?.recheck;
    if (!other || (!uncapped && countUniqueEpisodes(merged) > MAX_EPISODES_PER_SEASON)) {
      queue.unshift(job);
      return;
    }
    mergeTracks(other.fresh, job.tracks);
    mergeTracks(other.old, job.old);
    other.old = subtractTracks(other.old, other.fresh);
    other.applied.unshift(...job.applied);
    other.attempts = Math.max(other.attempts, job.attempts);
    other.timeoutRetries = Math.max(other.timeoutRetries || 0, job.timeoutRetries || 0);
    other.deferred = mergedDeferred([other, job]);
    other.recheck = other.recheck || job.recheck;
    planJob(other);
    log(`งาน #${job.id} ${scopeText(job)} — ไฟล์เปลี่ยนระหว่างตรวจ รวมเข้างาน #${other.id}`);
  }

  /** งานที่รวมจากหลายงานยังเป็น deferred หรือไม่ — มีงาน deferred อยู่ และไม่มีงานตรวจใหม่ทั้ง season รวมอยู่ด้วย */
  const mergedDeferred = (jobs) => jobs.some((j) => j.deferred) && !jobs.some((j) => j.recheck && !j.deferred);

  let wakeTimer = null;

  /** งานถัดไปที่ถึงเวลาแล้ว — งานรอ (notBefore: quota worker / ตรวจซ้ำหลัง timeout) ตั้ง timer ปลุกตามงานที่ถึงเวลาเร็วที่สุด */
  function nextReady() {
    const now = Date.now();
    const i = queue.findIndex((j) => !j.notBefore || j.notBefore <= now);
    if (i >= 0) return queue.splice(i, 1)[0];
    const wake = Math.min(...queue.map((j) => j.notBefore));
    if (Number.isFinite(wake)) {
      clearTimeout(wakeTimer);
      wakeTimer = setTimeout(() => { wakeTimer = null; void pump(); }, Math.max(1000, wake - now));
    }
    return null;
  }

  async function pump() {
    if (running || !queue.length) return;
    running = nextReady();
    if (!running) return;
    running.notBefore = null;
    running.status = 'running';
    running.message = '';
    persist();
    try {
      await runJob(running);
    } catch (err) {
      if (!running.cancelled) finish(running, 'failed', err.message);
    } finally {
      running = null;
      persist();
      setImmediate(pump);
    }
  }

  /**
   * เข้าคิว (fresh/old เป็นตอนของ season เดียว) — 1 season ของไฟล์มีงานตรวจได้ทีละงาน
   * - ตอนที่อยู่ในงานรอ quota worker หรือในงานที่กำลัง apply อยู่แล้ว ไม่นับซ้ำ
   * - งานของ season เดียวกันที่รอคิวหรือกำลัง report → ยกเลิก (หยุด process) แล้วรวมเข้างานใหม่ที่ตำแหน่งเดิมในคิว
   *   ตอนที่งานเดิมวางแผนตรวจไว้ (tracks) ถือเป็นตอนที่ต้องตรวจของงานใหม่
   * - ถ้ารวมแล้วตอนที่ต้องตรวจเกินเพดาน → ไม่ยกเลิกงานเดิม แยกตอนใหม่เป็นอีกงาน (ตัดตอนที่งานเดิมมีอยู่แล้วออก)
   * - ถ้างานใหม่ไม่มีตอนเพิ่มจากที่งานเดิมวางแผนไว้ → ไม่ทำอะไร (ไม่หยุดงานเดิมโดยเปล่าประโยชน์)
   * - recheck: งานตรวจใหม่ (ไม่มีเพดาน, apply --fix) — งานที่รวมกับงาน recheck เป็น recheck ด้วย และงานรอ quota ของ season นี้ถูกยกเป็น recheck
   */
  function enqueue(file, season, fresh, old, { recheck = false } = {}) {
    const handled = new Map();
    let upgradedWaiting = false;
    for (const j of queue) {
      if (!sameScope(j, file, season) || j.status !== 'waiting') continue;
      mergeTracks(handled, j.tracks);
      if (recheck && !j.recheck) {
        j.recheck = true;
        upgradedWaiting = true;
      }
    }
    if (upgradedWaiting) persist();
    const runningHere = !!running && sameScope(running, file, season);
    if (runningHere && running.phase === 'apply') mergeTracks(handled, running.tracks);
    const replaced = queue.filter((j) => sameScope(j, file, season) && j.status === 'queued');
    if (runningHere && running.phase !== 'apply' && !running.cancelled) replaced.push(running);

    const required = new Map();
    const candidates = new Map();
    for (const j of replaced) {
      mergeTracks(required, j.tracks);
      mergeTracks(candidates, j.old);
    }
    mergeTracks(required, fresh);
    mergeTracks(candidates, old);
    const mergedFresh = subtractTracks(required, handled);
    const mergedOld = subtractTracks(subtractTracks(candidates, mergedFresh), handled);
    const uncapped = recheck || replaced.some((j) => j.recheck);
    const canReplace = replaced.length > 0 && (uncapped || countUniqueEpisodes(mergedFresh) <= MAX_EPISODES_PER_SEASON);

    let jobFresh = mergedFresh;
    let jobOld = mergedOld;
    let jobReplaced = replaced;
    if (!canReplace) {
      const covered = new Map(handled);
      for (const j of replaced) mergeTracks(covered, j.tracks);
      jobFresh = subtractTracks(fresh, covered);
      jobOld = subtractTracks(subtractTracks(old, covered), jobFresh);
      jobReplaced = [];
    }
    const draft = { fresh: jobFresh, old: jobOld, tracks: new Map(), note: '' };
    const scope = scopeText({ file, season });
    planJob(draft);
    const planned = new Map();
    for (const j of jobReplaced) mergeTracks(planned, j.tracks);
    const upgrades = recheck && !jobReplaced.some((j) => j.recheck);
    if (jobReplaced.length && !upgrades && !subtractTracks(draft.tracks, planned).size) {
      if (draft.note) log(`${scope} — ${draft.note} — งานเดิมตรวจตอนชุดนี้อยู่แล้ว ไม่สร้างงานใหม่`);
      return;
    }
    if (!draft.tracks.size) {
      if (draft.note || jobOld.size) log(`${scope} — ${draft.note || 'ไม่มีตอนให้ตรวจ'} — ไม่สร้างงาน`);
      return;
    }

    const job = newJob(file, season, {
      fresh: jobFresh,
      old: jobOld,
      recheck: recheck || jobReplaced.some((j) => j.recheck),
      deferred: !recheck && mergedDeferred(jobReplaced),
      timeoutRetries: Math.max(0, ...jobReplaced.map((j) => j.timeoutRetries || 0)),
    });
    let at = jobReplaced.includes(running) ? 0 : queue.length;
    for (const j of jobReplaced) {
      job.name = job.name || j.name;
      job.applied.push(...(j.applied || []));
      if (j === running) {
        j.cancelled = true;
        if (activeProc) killTree(activeProc);
      } else {
        const i = queue.indexOf(j);
        at = Math.min(at, i);
        queue.splice(i, 1);
      }
      log(`ยกเลิกงาน #${j.id} ${scope} — รวมเข้างานใหม่ #${job.id}`);
    }
    queue.splice(Math.min(at, queue.length), 0, job);
    persist();
    setImmediate(pump);
  }

  restore();
  backfillRechecked();
  setImmediate(pump);

  /** ไฟล์ที่ fetch script เขียน: {id}-{slug}.txt ถ้าระบุ --id-prefix/--tmdb-id (เหมือน fetch script) ไม่งั้นค้นแบบ resolvePlaylistFile */
  function resolveOutput(dir, fname, idPrefix) {
    if (idPrefix && fs.existsSync(path.join(dir, `${idPrefix}-${fname}`))) return path.join(dir, `${idPrefix}-${fname}`);
    return path.join(dir, resolvePlaylistFile({ playlistDir: dir, fname }));
  }

  return {
    /**
     * เรียกก่อน spawn fetch script — รอ apply ของไฟล์นั้นจบ แล้วนับว่าไฟล์กำลังถูก fetch
     * คืน ticket (ส่งให้ afterFetch) หรือ null ถ้าไม่ใช่ tab ที่ดูแล
     * --update-meta นับเป็นการเขียนไฟล์ (กัน apply แทรก) แต่ไม่เข้าคิวตรวจ
     * onWait: เรียกครั้งเดียวถ้าต้องรอ apply ของไฟล์นั้น
     */
    async beginFetch(args, onWait = () => {}) {
      if (!Array.isArray(args)) return null;
      const tab = argValue(args, '--type');
      const output = argValue(args, '--output');
      if (!SKIP_TABS.has(tab) || !output || path.basename(output) !== output) return null;
      const dirRel = playlistDirOf(tab);
      if (!dirRel) return null;
      const dir = path.join(root, dirRel);
      const fname = output.endsWith('.txt') ? output : `${output}.txt`;
      const idPrefix = argValue(args, '--id-prefix') || argValue(args, '--tmdb-id');
      let file;
      try {
        file = resolveOutput(dir, fname, idPrefix);
      } catch {
        return null;
      }
      if (locked.has(file)) onWait();
      await markBusy(file);
      const updateMeta = args.some((a) => a === '--update-meta' || String(a).startsWith('--update-meta='));
      const track = enabled && !updateMeta;
      const knownUrls = new Set();
      if (track) for (const { station } of walkStations(readPlaylist(file))) if (station.url) knownUrls.add(station.url);
      return { dir, fname, idPrefix, file, track, knownUrls, target: targetTrackOf(args) };
    },

    /** เรียกเมื่อ fetch script จบ — exit 0 แล้วมีตอนใหม่ → เข้าคิวแยกงานละ season ตามลำดับ season ในไฟล์ */
    afterFetch(ticket, code) {
      if (!ticket) return;
      unmarkBusy(ticket.file);
      if (code !== 0 || !ticket.track || !enabled) return;
      let file;
      try {
        file = resolveOutput(ticket.dir, ticket.fname, ticket.idPrefix);
      } catch {
        return;
      }
      const playlist = readPlaylist(file);
      const { fresh, old } = findCandidates(playlist, ticket.knownUrls, ticket.target);
      const freshBySeason = splitBySeason(fresh);
      const oldBySeason = splitBySeason(old);
      for (const season of new Set((playlist?.groups || []).map((g) => `${g.name}`))) {
        if (!freshBySeason.has(season) && !oldBySeason.has(season)) continue;
        enqueue(file, season, freshBySeason.get(season) || new Map(), oldBySeason.get(season) || new Map());
      }
    },

    /** เขียนไฟล์ playlist จากที่อื่น (เช่น /api/save-file) — รอ apply จบ และกัน apply แทรกระหว่างเขียน */
    async withFile(file, fn) {
      await markBusy(file);
      try {
        return await fn();
      } finally {
        unmarkBusy(file);
      }
    },

    setEnabled(value) {
      enabled = !!value;
      try {
        fs.mkdirSync(workDir, { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({ enabled }));
      } catch {}
      log(`auto ${enabled ? 'เปิด' : 'ปิด'}`);
    },

    /** ล้างประวัติงานที่จบแล้ว (ไม่แตะงานที่รอ/กำลังรัน) */
    clearHistory() {
      const n = history.length;
      history.length = 0;
      persist();
      log(`ล้างประวัติ ${n} งาน`);
    },

    /**
     * ตรวจ OP/ED ใหม่ทั้ง season (ผู้ใช้สั่งจาก CMS) — คืน { ok, episodes } หรือ { ok: false, error }
     * file = path เต็มของไฟล์ playlist, season = ชื่อ season ตามในไฟล์
     */
    recheck(file, season) {
      if (!available()) return { ok: false, error: 'ไม่พบ tools/.venv-skip หรือ skip-audit.py' };
      const playlist = readPlaylist(file);
      if (!playlist) return { ok: false, error: 'อ่านไฟล์ playlist ไม่ได้' };
      const tracks = new Map();
      for (const { season: s, trackName, idx, station } of walkStations(playlist)) {
        if (`${s.name}` !== season || !station.url) continue;
        const skip = station.skip;
        if (skip?.edited || (skip?.source === 'manual' && !(skip.segments || []).length)) continue;
        if (!tracks.has(trackName)) tracks.set(trackName, new Set());
        tracks.get(trackName).add(episodeLabelOf(station) || `#${idx}`);
      }
      if (!tracks.size) return { ok: false, error: `ไม่มีตอนให้ตรวจใน ${season}` };
      enqueue(file, season, tracks, new Map(), { recheck: true });
      log(`ตรวจใหม่ ${scopeText({ file, season })} — ${countUniqueEpisodes(tracks)} ตอน`);
      return { ok: true, episodes: countUniqueEpisodes(tracks) };
    },

    status() {
      return {
        enabled,
        available: available(),
        running: running && !running.cancelled ? publicJob(running) : null,
        queue: queue.map(publicJob),
        recent: history.map(publicJobWithResolution),
        rechecked: publicRechecked(),
      };
    },
  };
}

module.exports = { createSkipAuto, SKIP_TABS };
