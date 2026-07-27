// Performance harness for scripts/aura-engine.js
//
// Companion to aura-harness.mjs: that one asserts CORRECTNESS, this one asserts COST.
// It loads the REAL engine source in the same kind of vm sandbox, but every expensive
// operation the engine performs is counted:
//
//   * createEmbeddedDocuments / deleteEmbeddedDocuments  -> DB writes (each one triggers a
//     socket broadcast + PF1's O(n^2) applyChanges on every client, so this is THE metric)
//   * canvas.grid.measurePath                            -> distance measurements
//   * item.system.description reads                      -> Aura Range re-parses
//   * new Function(...)                                  -> formula compiles
//   * items.filter/find/some                             -> linear item scans
//   * console.log                                        -> DevTools retention pressure
//
// Scale is the real target: 30 tokens, 100 host buffs, 29 recipients all in range.
//
// Run:  node tests/perf-harness.mjs
//       node tests/perf-harness.mjs --baseline   (report only, always exit 0)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(__dirname, "..", "scripts", "aura-engine.js"), "utf8");
const SCOPE = "world";
const BASELINE_ONLY = process.argv.includes("--baseline");

// Scene shape. TOKENS-1 recipients are packed into a block well inside a 60 ft aura, so
// every recipient is genuinely eligible — this is the worst realistic case, not a toy.
const TOKENS = 30;
const BUFFS = 100;
const OTHER_ITEMS = 60;   // unrelated feats/features each recipient already carries
const AUDIT_MS = 700;     // must match AUDIT_INTERVAL_MS in the macro

// ---------- counters ----------
const C = {
  writes: 0, createCalls: 0, deleteCalls: 0, itemsCreated: 0,
  measure: 0, descParse: 0, compiles: 0, scans: 0, walked: 0, logs: 0, renders: 0, payload: 0,
};
const resetCounters = () => Object.keys(C).forEach(k => (C[k] = 0));

// ---------- mock document model (instrumented) ----------
let _idc = 0;
class Item {
  constructor(data, parent) {
    this._id = data._id || `item-${++_idc}`;
    this.id = this._id;
    this.name = data.name;
    this.type = data.type;
    this.flags = data.flags || {};
    this.sort = data.sort;
    this.parent = parent;
    this._system = data.system || {};
    // Counting description reads is how we detect the Aura Range regex re-parsing that the
    // engine does per pair-check instead of once per buff.
    this.system = new Proxy(this._system, {
      get(t, k) { if (k === "description") C.descParse++; return t[k]; },
      set(t, k, v) { t[k] = v; return true; },
    });
  }
  getFlag(scope, key) { return this.flags?.[scope]?.[key]; }
  async setFlag(scope, key, val) { (this.flags[scope] ??= {})[key] = val; return this; }
  toObject() {
    return JSON.parse(JSON.stringify({
      _id: this._id, name: this.name, type: this.type,
      system: this._system, flags: this.flags, sort: this.sort,
    }));
  }
}
class ItemCollection {
  constructor() { this._m = new Map(); }
  add(it) { this._m.set(it.id, it); }
  get(id) { return this._m.get(id); }
  delete(id) { this._m.delete(id); }
  // Every linear scan is charged for the full collection it walks.
  filter(fn) { C.scans++; C.walked += this._m.size; return [...this._m.values()].filter(fn); }
  find(fn) { C.scans++; C.walked += this._m.size; return [...this._m.values()].find(fn); }
  some(fn) { C.scans++; C.walked += this._m.size; return [...this._m.values()].some(fn); }
  map(fn) { return [...this._m.values()].map(fn); }
  countByName(n) { return [...this._m.values()].filter(i => i.name === n).length; }
  get size() { return this._m.size; }
  get contents() { return [...this._m.values()]; }
  // Direct iteration is charged too, otherwise rewriting `items.filter(...)` as `for (const i
  // of items)` would silently zero the counter without doing less work.
  [Symbol.iterator]() { C.scans++; C.walked += this._m.size; return this._m.values(); }
}
class Actor {
  constructor(id, name) {
    this.id = id; this.name = name; this.items = new ItemCollection();
    // A sheet that is OPEN, so render suppression is observable. Foundry re-renders an open
    // sheet on every embedded write unless {render: false} is passed — the mock does the same,
    // which is what lets the harness prove the engine suppresses and then refreshes once.
    this.sheet = { rendered: true, render: () => { C.renders++; } };
  }
  async createEmbeddedDocuments(_type, arr, opts = {}) {
    C.writes++; C.createCalls++; C.itemsCreated += arr.length;
    // What actually crosses the socket to every connected client, and lands in the world DB.
    C.payload += Buffer.byteLength(JSON.stringify(arr), "utf8");
    if (opts.render !== false) C.renders++;
    const made = [];
    for (const d of arr) { const it = new Item(JSON.parse(JSON.stringify(d)), this); this.items.add(it); made.push(it); }
    return made;
  }
  async deleteEmbeddedDocuments(_type, ids, opts = {}) {
    C.writes++; C.deleteCalls++;
    if (opts.render !== false) C.renders++;
    for (const id of ids) this.items.delete(id);
    return ids;
  }
}
class Token {
  constructor(id, name, actor, x = 0, y = 0) {
    this.id = id; this.name = name; this.actor = actor;
    this.document = { x, y, width: 1, height: 1, elevation: 0 };
    this.object = this;
  }
}

// ---------- world ----------
let world = { actors: new Map(), tokens: [] };
let clock = 1_000_000;
const hooks = {};
const RealFunction = Function;
// A long HTML description makes the Aura Range regex strip cost what it really costs.
const LONG_DESC = "<p>" + "<em>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</em> ".repeat(40) +
  "</p><p>Aura Range: 60</p>";
// 491 B — the measured MEAN description length of the real buffs in worlds/development.
// Used for the payload comparison so that number reflects this world rather than a fixture.
const REAL_DESC = "<p>" + "<em>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</em> ".repeat(7) +
  "</p><p>Aura Range: 60</p>";

const sandbox = {
  console: { log(...a) { C.logs++; void a; }, warn() {}, error() {} },
  setTimeout, clearTimeout,
  setInterval: () => 0, clearInterval: () => {},
  Date: { now: () => clock },
  Promise, JSON, Math, Array, Object, Number, String, RegExp, isNaN, isFinite, structuredClone,
  Function: function (...a) { C.compiles++; return RealFunction(...a); },
  foundry: {
    utils: {
      duplicate: (x) => JSON.parse(JSON.stringify(x)),
      hasProperty: (o, p) => { let c = o; for (const k of p.split(".")) { if (c == null || !(k in c)) return false; c = c[k]; } return true; },
      getProperty: (o, p) => { let c = o; for (const k of p.split(".")) { if (c == null) return undefined; c = c[k]; } return c; },
      mergeObject: (a, b) => Object.assign(a, b ?? {}),
    },
  },
  ui: { notifications: { info() {}, warn() {}, error() {} } },
  ChatMessage: { create: async () => {}, getWhisperRecipients: () => [] },
  Hooks: {
    on(n, f) { (hooks[n] ??= []).push(f); },
    off(n, f) { if (hooks[n]) hooks[n] = hooks[n].filter(x => x !== f); },
    once() {},
  },
  game: {
    system: { id: "pf1" },
    user: { id: "gm1", isGM: true },
    users: Object.assign([{ id: "gm1", isGM: true, active: true, name: "GM" }],
      { get(id) { return this.find(u => u.id === id); } }),
    get actors() { return world.actors; },
    socket: { emit() {}, on() {}, off() {} },
    // See aura-harness.mjs — the engine reads a world setting at grant time.
    settings: {
      settings: new Map(),
      _values: new Map(),
      register(ns, key, cfg) {
        const id = `${ns}.${key}`;
        if (this.settings.has(id)) throw new Error(`setting ${id} already registered`);
        this.settings.set(id, cfg);
        this._values.set(id, cfg.default);
      },
      get(ns, key) {
        const id = `${ns}.${key}`;
        if (!this.settings.has(id)) throw new Error(`setting ${id} not registered`);
        return this._values.get(id);
      },
      async set(ns, key, val) {
        const id = `${ns}.${key}`;
        this._values.set(id, val);
        const cfg = this.settings.get(id);
        if (cfg?.onChange) await cfg.onChange(val);
        return val;
      },
    },
  },
  canvas: {
    get tokens() {
      return { placeables: world.tokens, get: (id) => world.tokens.find(t => t.id === id), controlled: [] };
    },
    grid: {
      size: 100,
      measurePath: (pts) => { C.measure++; return { distance: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) / 100 * 5 }; },
    },
  },
};

const ctx = vm.createContext(sandbox);
vm.runInContext(SRC, ctx, { filename: "aura-distributor.js" });

const trackHostBuffs = hooks["updateItem"][0];
const idle = () => sandbox.game.pf1LinkedBuffs.aura.idle();
const auditTick = () => sandbox.game.pf1LinkedBuffs.aura.auditTick();
// __flipLock is a top-level `let` in the macro; vm shares the global lexical scope, so we can
// read its size directly to prove the Map is bounded rather than growing all session.
const flipLockSize = () => { try { return vm.runInContext("__flipLock.size", ctx); } catch { return -1; } };

// ---------- scene construction ----------
let hostBuffs = [];
async function buildScene({ active, desc = LONG_DESC }) {
  world = { actors: new Map(), tokens: [] };
  hostBuffs = [];
  const host = new Actor("host", "Host");
  host.system = { abilities: { str: { mod: 4 } } };
  world.actors.set("host", host);
  world.tokens.push(new Token("tHost", "Host", host, 0, 0));

  const recipientIds = [];
  for (let i = 0; i < TOKENS - 1; i++) {
    const a = new Actor("a" + i, "Ally" + i);
    a.system = { abilities: { str: { mod: 2 } } };
    world.actors.set(a.id, a);
    recipientIds.push(a.id);
    for (let k = 0; k < OTHER_ITEMS; k++) {
      await a.createEmbeddedDocuments("Item", [{ name: `Feat ${k}`, type: "feat", system: {} }]);
    }
    world.tokens.push(new Token("t" + i, "Ally" + i, a, (i % 6) * 100, Math.floor(i / 6) * 100));
  }
  for (let b = 0; b < BUFFS; b++) {
    const it = (await host.createEmbeddedDocuments("Item", [{
      name: `Buff ${b} (B${b})`, type: "buff",
      system: { active, description: { value: desc }, changes: [{ formula: "@abilities.str.mod", subTarget: "attack" }] },
      flags: { [SCOPE]: { eligibleActors: recipientIds } },
    }]))[0];
    hostBuffs.push(it);
  }
  clock += 2_000;    // expire any flip-debounce keys carried over from a previous scenario
  return host;
}

// ---------- reporting ----------
let failures = 0;
const rows = [];
// Hard budgets are all COUNTS — they are deterministic, so they gate.
function budget(metric, measured, target, note = "") {
  const ok = measured <= target;
  if (!ok) failures++;
  rows.push({ metric, measured, target, ok, note });
}
// Wall-clock in a mock is machine noise (a GC pause is enough to trip it), so timings are
// reported for context but never fail the run. The counts above are what actually determine
// the cost in a real world; if they hold, the milliseconds follow.
function advisory(metric, measured, target, note = "") {
  rows.push({ metric, measured, target, ok: measured <= target, note, advisory: true });
}
const fmt = (n) => typeof n === "number" && !Number.isInteger(n) ? n.toFixed(3) : String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

// =====================================================================
async function run() {
  console.log(`PERF HARNESS — ${TOKENS} tokens, ${BUFFS} host buffs, ${TOKENS - 1} recipients in range, ${OTHER_ITEMS} unrelated items each\n`);

  // ---- 1. The complaint: turn every host buff on at once ----
  await buildScene({ active: false });
  resetCounters();
  let t0 = performance.now();
  // Fire every toggle in the same tick — this is what "turning on a load of buffs at once"
  // actually looks like. Awaiting each one in turn would instead model a player clicking them
  // one at a time over several seconds, which is a different (and much easier) problem.
  const toggles = [];
  for (const hb of hostBuffs) {
    hb._system.active = true;
    toggles.push(trackHostBuffs(hb, { system: { active: true } }, {}, "gm1"));
  }
  await Promise.all(toggles);
  await idle();
  const burst = { ...C, ms: performance.now() - t0 };
  const recipientItems = world.actors.get("a0").items.size;

  budget("DB writes to turn on all 100 buffs", burst.writes, TOKENS - 1,
    "one batched create per recipient actor");
  budget("measurePath during the burst", burst.measure, 20_000, "one coalesced sweep, prefiltered");
  budget("Aura Range re-parses during burst", burst.compiles ? burst.descParse : burst.descParse, 2_000,
    "parse once per buff per pass");
  budget("new Function compiles during burst", burst.compiles, BUFFS, "one per distinct formula");
  budget("console.log during burst", burst.logs, 0, "DEBUG off");
  // One refresh per actor that actually changed — never one per write, and never zero (a
  // suppressed render with no follow-up would leave an open sheet stale).
  budget("sheet renders during burst", burst.renders, TOKENS - 1, "one refresh per touched actor");

  // ---- 2. Steady state: one settled audit tick ----
  // Warm up first: the very first tick after a change has a fingerprint to update (and may be
  // the periodic unconditional sweep). We want the cost of the TYPICAL tick, which is the one
  // that repeats every AUDIT_MS all session long.
  clock += 2_000;
  await auditTick();
  clock += 2_000;
  resetCounters();
  t0 = performance.now();
  await auditTick();
  const settled = { ...C, ms: performance.now() - t0 };

  budget("DB writes per settled tick", settled.writes, 0, "settled scene must write nothing");
  budget("measurePath per settled tick", settled.measure, 3_000, "");
  budget("Aura Range re-parses per settled tick", settled.descParse, BUFFS, "one per host buff");
  budget("items walked per settled tick", settled.walked, 20_000, "");
  budget("console.log per settled tick", settled.logs, 0, "");
  advisory("ms per settled tick", Number(settled.ms.toFixed(3)), 1.0, `repeats every ${AUDIT_MS}ms`);

  // ---- 2b. The full sweep still has to be sane on its own ----
  // Tier 3 runs unconditionally every 30s, and every real change triggers one. Measuring it
  // separately stops the cheap fingerprint tick from masking a regression in the actual pass.
  clock += 2_000;
  resetCounters();
  t0 = performance.now();
  await sandbox.game.pf1LinkedBuffs.aura.forceReconcile();
  const sweep = { ...C, ms: performance.now() - t0 };

  budget("DB writes per full sweep (settled)", sweep.writes, 0, "");
  budget("items walked per full sweep", sweep.walked, 20_000, "");
  advisory("ms per full sweep", Number(sweep.ms.toFixed(3)), 10.0, "runs on change + every 30s");

  // ---- 3. FLATNESS: does an idle tick get more expensive as buffs go live? ----
  // This is the test that actually guards against session-long degradation. A tick whose cost
  // scales with the number of live buffs IS the build-up mechanism.
  await buildScene({ active: false });
  const curve = [];
  for (const target of [0, 50, 100]) {
    while (hostBuffs.filter(h => h._system.active).length < target) {
      const hb = hostBuffs.find(h => !h._system.active);
      hb._system.active = true;
      await trackHostBuffs(hb, { system: { active: true } }, {}, "gm1");
    }
    await idle();
    clock += 2_000;
    await auditTick();          // absorb the fingerprint update caused by the change above
    clock += 2_000;
    resetCounters();
    const t = performance.now();
    await auditTick();          // the typical tick — this is what repeats all session
    curve.push({ live: target, ms: performance.now() - t, walked: C.walked, measure: C.measure });
  }
  const flatRatio = curve[0].ms > 0 ? curve[2].ms / curve[0].ms : Infinity;
  // The real assertion, and the whole point of the rebuild: an idle tick must not do MORE work
  // just because more buffs are live. That slope was the session-degradation mechanism.
  budget("idle-tick work GROWTH, 0 -> 100 buffs", curve[2].walked - curve[0].walked, 0,
    "items walked must not scale with buff count");
  budget("idle-tick measurePath GROWTH, 0 -> 100 buffs", curve[2].measure - curve[0].measure, 0, "");
  advisory("idle-tick ms ratio @100 vs @0 buffs", Number(flatRatio.toFixed(1)), 3.0, "timing only");

  // ---- 4. Bounded session state: does __flipLock ever release? ----
  const flipStart = flipLockSize();
  for (let round = 0; round < 5; round++) {
    for (let i = 0; i < TOKENS - 1; i++) {
      const a = new Actor(`r${round}a${i}`, `R${round}A${i}`);
      a.system = { abilities: { str: { mod: 2 } } };
      world.actors.set(a.id, a);
      world.tokens[i + 1] = new Token(`r${round}t${i}`, a.name, a, (i % 6) * 100, Math.floor(i / 6) * 100);
    }
    const ids = world.tokens.slice(1).map(t => t.actor.id);
    for (const hb of hostBuffs) hb.flags[SCOPE].eligibleActors = ids;
    clock += 10_000;
    await auditTick();
  }
  const flipEnd = flipLockSize();
  budget("__flipLock entries after 5 scene changes", flipEnd, 4_000,
    "must be evicted by TTL, not grow all session");

  // ---- 5. Socket payload, full vs lean ----
  // Measured with REAL_DESC (491 B — the mean of this world's actual buff descriptions), not
  // the long fixture above. A fixture with an unrealistically long description would inflate
  // the apparent saving; the whole reason this budget exists is that exactly that mistake was
  // made once already.
  async function distributeAndMeasure(lean) {
    await buildScene({ active: false, desc: REAL_DESC });
    await sandbox.game.pf1LinkedBuffs.aura.setLeanCopies(lean);
    clock += 2_000;
    resetCounters();
    const toggles = [];
    for (const hb of hostBuffs) {
      hb._system.active = true;
      toggles.push(trackHostBuffs(hb, { system: { active: true } }, {}, "gm1"));
    }
    await Promise.all(toggles);
    await idle();
    return { bytes: C.payload, items: C.itemsCreated };
  }
  const full = await distributeAndMeasure(false);
  const lean = await distributeAndMeasure(true);
  await sandbox.game.pf1LinkedBuffs.aura.setLeanCopies(false);

  const leanPct = full.bytes ? (100 * lean.bytes / full.bytes) : 100;
  budget("lean payload as % of full", Number(leanPct.toFixed(1)), 50,
    "lean copies must at least halve what crosses the socket");
  budget("items granted, lean vs full", Math.abs(lean.items - full.items), 0,
    "lean mode must change bytes, never which buffs land");

  // ---------- output ----------
  console.log("BUDGETS  (advisory rows are timings — reported, never gating)");
  const w = Math.max(...rows.map(r => r.metric.length));
  for (const r of rows) {
    const mark = r.advisory ? (r.ok ? "· " : "⚠ ") : (r.ok ? "✅" : "❌");
    console.log(`  ${mark} ${r.metric.padEnd(w)}  ${fmt(r.measured).padStart(11)}  (${r.advisory ? "guide" : "budget"} ${fmt(r.target)})${r.note ? "  — " + r.note : ""}`);
  }

  console.log(`\nFLATNESS CURVE (cost of one IDLE tick as buffs go live)`);
  console.log(`  live buffs   ms/tick   items walked   measurePath   % of GM thread @${AUDIT_MS}ms`);
  for (const p of curve) {
    console.log(`  ${String(p.live).padStart(10)}${p.ms.toFixed(3).padStart(10)}${fmt(p.walked).padStart(15)}${fmt(p.measure).padStart(14)}${(p.ms * 100 / AUDIT_MS).toFixed(3).padStart(18)}%`);
  }
  console.log(`  -> ratio @100 vs @0 buffs: ${flatRatio.toFixed(1)}x  (want <= 3x, i.e. flat)`);

  console.log(`\nSESSION STATE`);
  console.log(`  __flipLock: ${fmt(flipStart)} entries -> ${fmt(flipEnd)} after 5 scene changes`);
  console.log(`  recipients carried ${recipientItems} items each after the burst`);
  console.log(`  burst wall time: ${burst.ms.toFixed(0)} ms (mock DB; real Foundry adds PF1 applyChanges per write)`);

  console.log(`\n${"=".repeat(62)}`);
  if (BASELINE_ONLY) {
    console.log(`BASELINE RECORDED — ${failures} of ${rows.length} budgets currently unmet\n`);
    process.exit(0);
  }
  const gating = rows.filter(r => !r.advisory).length;
  console.log(`RESULT: ${gating - failures} of ${gating} gating budgets met, ${failures} unmet\n`);
  process.exit(failures ? 1 : 0);
}
run().catch(e => { console.error("Perf harness crashed:", e); process.exit(2); });
