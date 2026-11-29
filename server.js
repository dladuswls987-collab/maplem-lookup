// 메이플스토리M 조회 사이트 - 프록시 서버 (외부 패키지 없음, Node 18+)
// API 키는 서버에만 두고, 브라우저는 /api/* 만 호출합니다.
const http = require("http");
const fs = require("fs");
const path = require("path");

// ---- .env 읽기 (dotenv 없이) ----
const envPath = path.join(__dirname, ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const API_KEY = process.env.NEXON_API_KEY;
const PORT = Number(process.env.MAPLE_PORT) || Number(process.env.PORT) || 3001; // 내 PC는 3001(가계부 3000과 분리), Render 같은 호스팅은 PORT 사용
const BASE = "https://open.api.nexon.com/maplestorym/v1";
const CACHE_TTL_MS = 5 * 60 * 1000; // 같은 요청은 5분간 캐시 (호출 한도 절약)

if (!API_KEY) {
  console.error("❌ NEXON_API_KEY가 없습니다. .env 파일을 만들어 주세요 (.env.example 참고).");
  process.exit(1);
}

// ---- 넥슨 API 호출: 순서대로 천천히 + 한도 초과 시 재시도 + 캐시 ----
const MIN_GAP_MS = Number(process.env.MIN_GAP_MS) || 300; // 요청 사이 최소 간격 (개발 키는 한도가 낮음)
const cache = new Map();
const notFound = new Map(); // "없는 캐릭터" 결과도 기억해서 같은 요청 반복 방지
let queue = Promise.resolve();
let lastCall = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function throttled(fn) {
  const run = queue.then(async () => {
    const wait = lastCall + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    return fn();
  });
  queue = run.catch(() => {});
  return run;
}

async function nexon(endpoint, params = {}) {
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== ""))
  );
  const url = `${BASE}${endpoint}?${qs}`;
  // 캐릭터 식별자(/id)는 거의 안 바뀌므로 하루, 나머지는 5분 캐시
  const ttl = endpoint === "/id" ? 24 * 3600 * 1000 : CACHE_TTL_MS;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.data;
  const miss = notFound.get(url);
  if (miss && Date.now() - miss.t < 10 * 60 * 1000) throw miss.err;

  for (let attempt = 0; ; attempt++) {
    const res = await throttled(() => fetch(url, { headers: { "x-nxopen-api-key": API_KEY, accept: "application/json" } }));
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      cache.set(url, { t: Date.now(), data });
      return data;
    }
    const err = new Error(data?.error?.message || `넥슨 API 오류 (${res.status})`);
    err.status = res.status;
    err.code = data?.error?.name;
    // 한도 초과면 잠깐 쉬고 최대 3번 다시 시도
    if ((err.code === "OPENAPI00007" || res.status === 429) && attempt < 3) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (endpoint === "/id" && res.status === 400) notFound.set(url, { t: Date.now(), err });
    throw err;
  }
}

// 일부 항목이 실패해도 나머지는 보여주기
const safe = (p) => p.then((d) => d).catch((e) => ({ _error: e.message }));

// ---- 서버(월드) 목록: 랭킹 데이터에서 실제 이름을 모아 하루 동안 캐시 ----
const FALLBACK_WORLDS = ["스카니아", "베라", "루나", "제니스", "크로아", "유니온", "엘리시움", "이노시스", "레드", "오로라", "아케인", "노바"];
// 서버 목록은 파일(worlds.json)에도 저장해서 서버를 껐다 켜도 다시 부르지 않음
const WORLDS_FILE = path.join(__dirname, "worlds.json");
let worldsCache = { t: 0, list: null };
try { worldsCache = JSON.parse(fs.readFileSync(WORLDS_FILE, "utf8")); } catch {}
async function getWorlds() {
  if (worldsCache.list && Date.now() - worldsCache.t < 24 * 3600 * 1000) return worldsCache.list;
  const found = new Set();
  const date = yesterdayKST();
  for (const type of ["level", "combat-power"]) {
    try {
      const r = await nexon(`/ranking/${type}`, { date });
      (r.ranking || []).forEach((x) => x.world_name && found.add(x.world_name));
    } catch {}
  }
  if (!found.size) return worldsCache.list || FALLBACK_WORLDS; // 실패하면 저장하지 않고 다음에 다시 시도
  FALLBACK_WORLDS.forEach((w) => found.add(w)); // 랭킹에 안 보인 서버도 빠지지 않게
  const list = [...found].sort((a, b) => a.localeCompare(b, "ko"));
  worldsCache = { t: Date.now(), list };
  try { fs.writeFileSync(WORLDS_FILE, JSON.stringify(worldsCache)); } catch {}
  return list;
}

// 동시에 너무 많이 부르지 않도록 몇 개씩 나눠서 실행
async function limited(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

// 캐릭터 상세 묶음
async function characterDetail(ocid) {
    const [basic, stat, item, guild, union] = await Promise.all([
      nexon("/character/basic", { ocid }),
      safe(nexon("/character/stat", { ocid })),
      safe(nexon("/character/item-equipment", { ocid })),
      safe(nexon("/character/guild", { ocid })),
      safe(nexon("/user/union", { ocid })),
    ]);
    const detail = { ocid, basic, stat, item, guild, union };
    try { detail.history = recordDetail(detail); } catch {}
    try {
      rankCharacter(ocid, { name: basic.character_name, world: basic.world_name, cls: basic.character_class, lv: basic.character_level, image: basic.character_image }, item?.item_equipment);
    } catch {}
    return detail;
}


// ---- 아이템 평가 기준: 랭킹 유저 표본의 장비를 하루 한 번 모아 비교 ----
// 전체 유저를 다 조회하는 건 호출 한도 때문에 불가능해서, 전투력 랭킹에서 고르게 뽑은 표본을 씀
const BENCH_FILE = path.join(__dirname, "bench.json");
const BENCH_SIZE = Number(process.env.BENCH_SIZE) || 40;
let bench = { t: 0, count: 0, slots: {} };
try { bench = JSON.parse(fs.readFileSync(BENCH_FILE, "utf8")); } catch {}
let benchState = { building: false, done: 0, total: 0 };
const slotKey = (it) => String(it.item_equipment_slot_name || it.item_equipment_page_name || "").replace(/\s*\(\d+번째 슬롯\)/, "").trim();

async function buildBench() {
  if (benchState.building) return;
  benchState = { building: true, done: 0, total: BENCH_SIZE };
  try {
    const date = yesterdayKST();
    let pool = [];
    for (const page of [1, 2, 4, 8]) {
      try { pool.push(...((await nexon("/ranking/combat-power", { date, page })).ranking || [])); } catch {}
      await sleep(800);
    }
    if (!pool.length) return;
    rankPool = { t: Date.now(), list: pool.map((r) => ({ n: r.character_name, w: r.world_name, c: r.character_class })) };
    try { fs.writeFileSync(POOL_FILE, JSON.stringify(rankPool)); } catch {}
    // 상위부터 중위권까지 고르게 뽑기
    const step = Math.max(1, Math.floor(pool.length / BENCH_SIZE));
    const picks = pool.filter((_, i) => i % step === 0).slice(0, BENCH_SIZE);
    benchState.total = picks.length;
    const slots = {}, samples = [];
    let count = 0;
    for (const r of picks) {
      await sleep(1000); // 사용자 조회가 먼저 처리되도록 천천히
      try {
        const { ocid } = await nexon("/id", { world_name: r.world_name, character_name: r.character_name });
        const eq = await nexon("/character/item-equipment", { ocid });
        samples.push({ ocid, owner: { name: r.character_name, world: r.world_name, cls: r.character_class, lv: r.character_level }, items: eq.item_equipment || [] });
        for (const it of eq.item_equipment || []) {
          const k = slotKey(it); if (!k) continue;
          const keys = k === "무기" && it.item_equipment_page_name ? [k, `무기:${it.item_equipment_page_name}`] : [k];
          for (const kk of keys) {
            const sl = (slots[kk] ||= { cp: [], star: [] });
            if (it.item_combat_power != null && Number(it.item_combat_power) > 0) sl.cp.push(Number(it.item_combat_power));
            if (it.starforce_upgrade != null) sl.star.push(Number(it.starforce_upgrade) || 0);
          }
        }
        count++;
      } catch (e) { if (FATAL.includes(e.code)) break; }
      benchState.done++;
    }
    if (count) {
      for (const v of Object.values(slots)) { v.cp.sort((a, b) => a - b); v.star.sort((a, b) => a - b); }
      bench = { t: Date.now(), count, date, slots };
      fs.writeFileSync(BENCH_FILE, JSON.stringify(bench));
      // 기준이 정해진 뒤 표본 랭커들도 아이템 랭킹에 반영
      for (const smp of samples) { try { rankCharacter(smp.ocid, smp.owner, smp.items); } catch {} }
    }
  } finally { benchState.building = false; }
}
function benchIfStale() { if (Date.now() - (bench.t || 0) > 24 * 3600 * 1000) buildBench().catch(() => {}); }
setTimeout(benchIfStale, 5000);
setInterval(benchIfStale, 3600 * 1000);


// ---- 무기 종류별 비교: 같은 직업 랭커의 무기만 따로 모음 (직업별 하루 1회) ----
const POOL_FILE = path.join(__dirname, "rank-pool.json");
const WEAPON_FILE = path.join(__dirname, "bench-weapon.json");
const WEAPON_SAMPLE = Number(process.env.WEAPON_SAMPLE) || 15;
let rankPool = { t: 0, list: [] };
try { rankPool = JSON.parse(fs.readFileSync(POOL_FILE, "utf8")); } catch {}
let weaponBench = {}; // { [직업]: { t, count, types: { [무기종류]: {cp, star} } } }
try { weaponBench = JSON.parse(fs.readFileSync(WEAPON_FILE, "utf8")); } catch {}
const weaponState = {}; // { [직업]: { building, done, total } }

async function ensurePool() {
  if (rankPool.list?.length && Date.now() - rankPool.t < 24 * 3600 * 1000) return rankPool.list;
  const date = yesterdayKST(), pool = [];
  for (const page of [1, 2, 4, 8]) {
    try { pool.push(...((await nexon("/ranking/combat-power", { date, page })).ranking || [])); } catch {}
  }
  if (pool.length) {
    rankPool = { t: Date.now(), list: pool.map((r) => ({ n: r.character_name, w: r.world_name, c: r.character_class })) };
    try { fs.writeFileSync(POOL_FILE, JSON.stringify(rankPool)); } catch {}
  }
  return rankPool.list || [];
}

async function buildWeapon(cls) {
  if (weaponState[cls]?.building) return;
  weaponState[cls] = { building: true, done: 0, total: 0 };
  try {
    const list = (await ensurePool()).filter((r) => r.c === cls);
    const step = Math.max(1, Math.floor(list.length / WEAPON_SAMPLE));
    const picks = list.filter((_, i) => i % step === 0).slice(0, WEAPON_SAMPLE);
    weaponState[cls].total = picks.length;
    const types = {}, stats = {};
    let count = 0;
    for (const r of picks) {
      await sleep(600);
      try {
        const { ocid } = await nexon("/id", { world_name: r.w, character_name: r.n });
        const eq = await nexon("/character/item-equipment", { ocid });
        try { rankCharacter(ocid, { name: r.n, world: r.w, cls: r.c }, eq.item_equipment); } catch {}
        // 직업 통계용: 부위별로 어떤 장비를 쓰는지, 스타포스·전투력
        for (const it of eq.item_equipment || []) {
          const k = slotKey(it); if (!k) continue;
          const st = (stats[k] ||= { items: {}, star: [], cp: [], n: 0 });
          st.n++;
          const nm = it.item_name || "?";
          const e = (st.items[nm] ||= { n: 0, icon: it.item_icon || null, grade: it.item_grade || null });
          e.n++;
          if (it.starforce_upgrade != null) st.star.push(Number(it.starforce_upgrade) || 0);
          if (Number(it.item_combat_power) > 0) st.cp.push(Number(it.item_combat_power));
        }
        const wpn = (eq.item_equipment || []).find((it) => slotKey(it) === "무기");
        if (wpn) {
          const t = (types[wpn.item_equipment_page_name || "무기"] ||= { cp: [], star: [] });
          if (Number(wpn.item_combat_power) > 0) t.cp.push(Number(wpn.item_combat_power));
          if (wpn.starforce_upgrade != null) t.star.push(Number(wpn.starforce_upgrade) || 0);
          count++;
        }
      } catch (e) { if (FATAL.includes(e.code)) break; }
      weaponState[cls].done++;
    }
    for (const v of Object.values(types)) { v.cp.sort((a, b) => a - b); v.star.sort((a, b) => a - b); }
    for (const v of Object.values(stats)) { v.star.sort((a, b) => a - b); v.cp.sort((a, b) => a - b); }
    weaponBench[cls] = { t: Date.now(), count, types, stats, people: picks.length };
    try { fs.writeFileSync(WEAPON_FILE, JSON.stringify(weaponBench)); } catch {}
  } finally { weaponState[cls].building = false; }
}


// ---- 성장 기록: 조회한 캐릭터의 전투력·레벨 등을 날짜별로 저장, 매일 자동 갱신 ----
const HIST_FILE = path.join(__dirname, "history.json");
let history = {};
try { history = JSON.parse(fs.readFileSync(HIST_FILE, "utf8")); } catch {}
let histTimer = null;
function saveHistory() {
  clearTimeout(histTimer);
  histTimer = setTimeout(() => { try { fs.writeFileSync(HIST_FILE, JSON.stringify(history)); } catch {} }, 1000);
}
const todayKST = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const statOf = (stat, name) => {
  const v = (stat?.stat || []).find((x) => x.stat_name === name)?.stat_value;
  return v == null ? null : Number(String(v).replace(/,/g, ""));
};
function recordSnapshot(ocid, patch, meta) {
  const h = (history[ocid] ||= { points: [] });
  if (meta) Object.assign(h, meta);
  h.lastSeen = Date.now();
  const d = todayKST();
  let p = h.points.find((x) => x.d === d);
  if (!p) { p = { d }; h.points.push(p); h.points.sort((a, b) => a.d.localeCompare(b.d)); }
  for (const [k, v] of Object.entries(patch)) if (v != null && !Number.isNaN(v)) p[k] = v;
  if (h.points.length > 400) h.points = h.points.slice(-400);
  saveHistory();
  return h.points;
}
function recordDetail(detail) {
  const b = detail.basic || {};
  return recordSnapshot(detail.ocid, {
    cp: statOf(detail.stat, "전투력"), lv: Number(b.character_level) || null,
    exp: b.character_exp_rate != null ? Number(b.character_exp_rate) : null,
    union: detail.union?.union_level != null ? Number(detail.union.union_level) : null,
  }, { name: b.character_name, world: b.world_name, cls: b.character_class });
}
// 최근 30일 안에 조회된 캐릭터는 하루 한 번 자동 기록 (한 번에 최대 30명)
async function dailyRefresh() {
  const d = todayKST();
  const due = Object.entries(history)
    .filter(([, h]) => Date.now() - (h.lastSeen || 0) < 30 * 24 * 3600 * 1000 && !h.points.some((p) => p.d === d))
    .slice(0, 30);
  for (const [ocid, h] of due) {
    await sleep(1200);
    try {
      const [basic, stat, union] = await Promise.all([
        nexon("/character/basic", { ocid }), safe(nexon("/character/stat", { ocid })), safe(nexon("/user/union", { ocid })),
      ]);
      const seen = h.lastSeen;
      recordDetail({ ocid, basic, stat, union });
      history[ocid].lastSeen = seen; // 자동 기록은 '조회'로 치지 않음
    } catch (e) { if (FATAL.includes(e.code)) break; }
  }
}
setTimeout(() => dailyRefresh().catch(() => {}), 60 * 1000);
setInterval(() => dailyRefresh().catch(() => {}), 3600 * 1000);


// ---- 아이템 랭킹: 부위별 최강 장비 TOP 10 + 장비 점수 캐릭터 순위 ----
const TOP_FILE = path.join(__dirname, "item-ranking.json");
let itemRank = { top: {}, scores: {} }; // top: {부위: [장비…]}, scores: {ocid: {...}}
try { itemRank = JSON.parse(fs.readFileSync(TOP_FILE, "utf8")); } catch {}
itemRank.top ||= {}; itemRank.scores ||= {};
let rankTimer = null;
function saveRank() {
  clearTimeout(rankTimer);
  rankTimer = setTimeout(() => { try { fs.writeFileSync(TOP_FILE, JSON.stringify(itemRank)); } catch {} }, 1500);
}
const pctTop = (arr, v) => { // 표본 안에서 상위 몇 %인지 (표본 5개 미만이면 계산 안 함)
  if (!arr || arr.length < 5 || v == null) return null;
  const below = arr.filter((x) => x < v).length, eq = arr.filter((x) => x === v).length;
  return Math.max(1, Math.round((1 - (below + eq / 2) / arr.length) * 100));
};
// 캐릭터 한 명의 장비를 랭킹에 반영
function rankCharacter(ocid, owner, items) {
  if (!items?.length) return;
  // 1) 부위별 최강 장비
  for (const it of items) {
    const base = slotKey(it);
    const k = base === "무기" && it.item_equipment_page_name ? `무기 · ${it.item_equipment_page_name}` : base; // 무기는 종류별로
    const cp = Number(it.item_combat_power) || 0;
    if (!k || cp <= 0) continue;
    const list = (itemRank.top[k] ||= []).filter((x) => !(x.ocid === ocid && x.name === it.item_name));
    list.push({ ocid, name: it.item_name, icon: it.item_icon || null, grade: it.item_grade || null, star: Number(it.starforce_upgrade) || 0,
      cp, type: k === "무기" ? it.item_equipment_page_name || null : null, owner: owner.name, world: owner.world, cls: owner.cls, t: Date.now() });
    list.sort((a, b) => b.cp - a.cp);
    itemRank.top[k] = list.slice(0, 10);
  }
  // 2) 장비 점수: 같은 부위 표본 대비 위치를 0~100점으로 바꿔 평균
  const pts = [], cnt = { S: 0, A: 0, B: 0, C: 0 };
  for (const it of items) {
    const k = slotKey(it);
    let sl = bench.slots?.[k];
    if (k === "무기") sl = bench.slots?.[`무기:${it.item_equipment_page_name}`];
    if (!sl) continue;
    const cp = Number(it.item_combat_power);
    let top = cp > 0 ? pctTop(sl.cp, cp) : null;
    if (top == null && it.starforce_upgrade != null) top = pctTop(sl.star, Number(it.starforce_upgrade) || 0);
    if (top == null) continue;
    pts.push(100 - top);
    cnt[top <= 10 ? "S" : top <= 30 ? "A" : top <= 60 ? "B" : "C"]++;
  }
  if (pts.length >= 5) {
    itemRank.scores[ocid] = { ocid, name: owner.name, world: owner.world, cls: owner.cls, lv: owner.lv || null,
      image: owner.image || null, score: Math.round(pts.reduce((a, b) => a + b, 0) / pts.length), cnt, rated: pts.length, t: Date.now() };
  }
  saveRank();
}

// 키 문제·한도 초과·점검 같은 오류는 "못 찾음"으로 넘기지 않고 바로 알림
const FATAL = ["OPENAPI00005", "OPENAPI00007", "OPENAPI00011"];

// ---- 라우트 ----
const routes = {
  "/api/worlds": async () => ({ worlds: await getWorlds() }),
  "/api/bench": async () => ({ ...bench, state: benchState }),
  // 아이템 랭킹
  "/api/item-ranking": async () => ({ top: itemRank.top, benchCount: bench.count || 0, benchDate: bench.date || null }),
  "/api/score-ranking": async (q) => {
    const cls = q.get("cls");
    let list = Object.values(itemRank.scores);
    if (cls) list = list.filter((x) => x.cls === cls);
    list.sort((a, b) => b.score - a.score || b.cnt.S - a.cnt.S);
    return { list: list.slice(0, 100), total: Object.keys(itemRank.scores).length };
  },
  "/api/history": async (q) => ({ points: history[q.get("ocid")]?.points || [] }),

  // 랭킹 표본에 있는 직업 목록 (많은 순)
  "/api/classes": async () => {
    const list = await ensurePool();
    const cnt = {};
    list.forEach((r) => r.c && (cnt[r.c] = (cnt[r.c] || 0) + 1));
    return { classes: Object.entries(cnt).sort((a, b) => b[1] - a[1]).map(([c, n]) => ({ c, n })) };
  },
  // 직업별 랭커 장비 통계: /api/class-stats?cls=나이트로드
  "/api/class-stats": async (q) => {
    const cls = q.get("cls");
    if (!cls) throw Object.assign(new Error("직업을 골라주세요."), { status: 400 });
    const wb = weaponBench[cls];
    const fresh = wb && wb.stats && Date.now() - wb.t < 24 * 3600 * 1000;
    if (!fresh && !weaponState[cls]?.building) buildWeapon(cls).catch(() => {});
    if (weaponState[cls]?.building) return { status: "building", ...weaponState[cls] };
    return wb?.stats ? { status: "ready", t: wb.t, people: wb.count, stats: wb.stats } : { status: "none" };
  },
  // 무기 종류별 비교 데이터: /api/bench-weapon?cls=나이트로드&type=아대
  "/api/bench-weapon": async (q) => {
    const cls = q.get("cls"), type = q.get("type");
    if (!cls || !type) throw Object.assign(new Error("잘못된 요청입니다."), { status: 400 });
    const wb = weaponBench[cls];
    const fresh = wb && Date.now() - wb.t < 24 * 3600 * 1000;
    if (!fresh && !weaponState[cls]?.building) buildWeapon(cls).catch(() => {});
    if (weaponState[cls]?.building) return { status: "building", ...weaponState[cls] };
    const t = wb?.types?.[type];
    return t ? { status: "ready", count: t.cp.length || t.star.length, ...t } : { status: "none" };
  },

  // 추가 정보 (탭을 눌렀을 때만 불러옴): /api/part?ocid=...&part=pet
  "/api/part": async (q) => {
    const ocid = q.get("ocid");
    const PARTS = {
      pet: ["/character/pet-equipment"],
      hexa: ["/character/hexamatrix-skill", "/character/hexamatrix-stat"],
      vmatrix: ["/character/vmatrix"],
      symbol: ["/character/symbol"],
      jewel: ["/character/jewel"],
      android: ["/character/android-equipment"],
    };
    const eps = PARTS[q.get("part")];
    if (!ocid || !eps) throw Object.assign(new Error("잘못된 요청입니다."), { status: 400 });
    const results = await Promise.all(eps.map((e) => safe(nexon(e, { ocid }))));
    const out = Object.assign({}, ...results);
    if (history[ocid]) {
      if (out.hexamatrix_total_score != null) recordSnapshot(ocid, { hexa: Number(out.hexamatrix_total_score) });
      if (out.vmatrix_total_score != null) recordSnapshot(ocid, { v: Number(out.vmatrix_total_score) });
    }
    return out;
  },

  // 캐릭터 조회
  //  - /api/character?world=스카니아&name=닉네임  → 해당 서버에서 조회
  //  - /api/character?name=닉네임                  → 모든 서버에서 찾아봄
  //  - /api/character?ocid=...                     → 고른 캐릭터 상세
  "/api/character": async (q) => {
    if (q.get("ocid")) return characterDetail(q.get("ocid"));
    let name = (q.get("name") || "").trim();
    let world = (q.get("world") || "").trim();
    if (!name) throw Object.assign(new Error("닉네임을 입력하세요."), { status: 400 });

    // "스카니아 텔매" 또는 "스카니아텔매"처럼 서버명을 앞에 붙여 쓴 경우 알아서 나눔
    const known = [...new Set([...(await getWorlds()), ...FALLBACK_WORLDS])].sort((a, b) => b.length - a.length);
    const compact = name.replace(/\s+/g, "");
    let guess = null;
    if (!world) {
      const w = known.find((k) => compact.startsWith(k) && compact.length > k.length);
      if (w) guess = { world: w, name: compact.slice(w.length) };
    }
    name = compact; // 닉네임에는 공백이 없으므로 제거
    if (guess) {
      try {
        const { ocid } = await nexon("/id", { world_name: guess.world, character_name: guess.name });
        return characterDetail(ocid);
      } catch (e) {
        if (FATAL.includes(e.code)) throw e;
        // 못 찾으면 원래 입력 그대로 닉네임으로 보고 계속 진행
      }
    }

    if (world && world !== "전체") {
      const { ocid } = await nexon("/id", { world_name: world, character_name: name });
      return characterDetail(ocid);
    }

    // 전체 서버 검색
    const worlds = await getWorlds();
    const hits = (
      await limited(worlds, 2, async (w) => {
        try {
          const { ocid } = await nexon("/id", { world_name: w, character_name: name });
          return ocid ? { world: w, ocid } : null;
        } catch (e) {
          if (FATAL.includes(e.code)) throw e;
          return null;
        }
      })
    ).filter(Boolean);

    if (!hits.length) throw Object.assign(new Error(`'${name}' 캐릭터를 어느 서버에서도 찾지 못했어요.`), { status: 404 });
    if (hits.length === 1) return characterDetail(hits[0].ocid);

    // 같은 닉네임이 여러 서버에 있으면 고를 수 있게 목록으로
    const matches = await Promise.all(
      hits.map(async (h) => {
        const b = await safe(nexon("/character/basic", { ocid: h.ocid }));
        return { world: h.world, ocid: h.ocid, level: b.character_level, cls: b.character_class, image: b.character_image, name: b.character_name || name };
      })
    );
    return { matches };
  },

  // 랭킹: /api/ranking?type=combat-power&date=2026-11-26&world=스카니아&page=1
  "/api/ranking": async (q) => {
    const types = ["level", "combat-power", "union", "dojang", "root-of-time", "kerning-m-tower", "achievement"];
    const type = q.get("type") || "combat-power";
    if (!types.includes(type)) throw Object.assign(new Error("지원하지 않는 랭킹 종류입니다."), { status: 400 });
    return nexon(`/ranking/${type}`, {
      date: q.get("date") || yesterdayKST(),
      world_name: q.get("world") || undefined,
      page: q.get("page") || undefined,
    });
  },

  // 공지사항
  "/api/notice": async () => nexon("/notice"),
};

function yesterdayKST() {
  const d = new Date(Date.now() + 9 * 3600 * 1000 - 24 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

// ---- 정적 파일 + API 서버 ----
const imgCache = new Map();
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml" };
const PUBLIC = path.join(__dirname, "public");

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    // 넥슨 이미지 중계: 카드 이미지 저장 시 브라우저 보안 제한을 피하기 위함 (넥슨 주소만 허용)
    if (url.pathname === "/api/img") {
      const u = url.searchParams.get("u") || "";
      if (!/^https:\/\/open\.api\.nexon\.com\/static\//.test(u)) { res.writeHead(400); return res.end(); }
      try {
        let hit = imgCache.get(u);
        if (!hit) {
          const r = await fetch(u);
          if (!r.ok) throw new Error();
          hit = { type: r.headers.get("content-type") || "image/png", buf: Buffer.from(await r.arrayBuffer()) };
          if (imgCache.size > 400) imgCache.delete(imgCache.keys().next().value);
          imgCache.set(u, hit);
        }
        res.writeHead(200, { "content-type": hit.type, "cache-control": "public, max-age=86400" });
        return res.end(hit.buf);
      } catch { res.writeHead(502); return res.end(); }
    }

    if (routes[url.pathname]) {
      try {
        const data = await routes[url.pathname](url.searchParams);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(data));
      } catch (e) {
        const status = e.status && e.status < 600 ? e.status : 500;
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: friendly(e) }));
      }
      return;
    }

    const file = path.normalize(path.join(PUBLIC, url.pathname === "/" ? "index.html" : url.pathname));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, () => console.log(`✅ http://localhost:${PORT} 에서 실행 중`));

function friendly(e) {
  const map = {
    OPENAPI00003: "유효하지 않은 캐릭터/식별자입니다. 월드와 캐릭터명을 확인하세요.",
    OPENAPI00005: "API 키가 올바르지 않습니다.",
    OPENAPI00007: "넥슨 API 호출 한도를 넘었어요. 1분 정도 뒤에 다시 조회해 주세요. (서버를 고르고 검색하면 호출이 훨씬 적어요)",
    OPENAPI00009: "아직 데이터가 준비되지 않았습니다.",
    OPENAPI00011: "넥슨 API 점검 중입니다.",
  };
  return map[e.code] || e.message;
}
