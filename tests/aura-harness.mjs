// Headless regression harness for scripts/aura-engine.js
// Mocks the Foundry VTT globals the engine depends on (game/canvas/Hooks/etc.),
// loads the REAL engine source in a vm sandbox, then drives the scenarios that
// were duplicating buffs / breaking onlyOthers and asserts on the results.
//
// Run:  node tests/aura-harness.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(__dirname, "..", "scripts", "aura-engine.js"), "utf8");
const SCOPE = "world";

// ---------- tiny test framework ----------
let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}

// ---------- mock document model ----------
let _idc = 0;
class Item {
  constructor(data, parent) {
    this._id = data._id || `item-${++_idc}`;
    this.id = this._id;
    this.name = data.name;
    this.type = data.type;
    this.system = data.system || {};
    this.flags = data.flags || {};
    this.sort = data.sort;
    this.parent = parent;
  }
  getFlag(scope, key) { return this.flags?.[scope]?.[key]; }
  async setFlag(scope, key, val) { (this.flags[scope] ??= {})[key] = val; return this; }
  toObject() {
    return JSON.parse(JSON.stringify({
      _id: this._id, name: this.name, type: this.type,
      system: this.system, flags: this.flags, sort: this.sort,
    }));
  }
}
class ItemCollection {
  constructor() { this._m = new Map(); }
  add(it) { this._m.set(it.id, it); }
  get(id) { return this._m.get(id); }
  delete(id) { this._m.delete(id); }
  filter(fn) { return [...this._m.values()].filter(fn); }
  find(fn) { return [...this._m.values()].find(fn); }
  some(fn) { return [...this._m.values()].some(fn); }
  map(fn) { return [...this._m.values()].map(fn); }
  countByName(n) { return this.filter(i => i.name === n).length; }
  get contents() { return [...this._m.values()]; }
  [Symbol.iterator]() { return this._m.values(); }
}
class Actor {
  constructor(id, name) { this.id = id; this.name = name; this.items = new ItemCollection(); }
  async createEmbeddedDocuments(_type, arr) {
    const made = [];
    for (const d of arr) { const it = new Item(JSON.parse(JSON.stringify(d)), this); this.items.add(it); made.push(it); }
    return made;
  }
  async deleteEmbeddedDocuments(_type, ids) { for (const id of ids) this.items.delete(id); return ids; }
}
class Token {
  constructor(id, name, actor, x = 0, y = 0) {
    this.id = id; this.name = name; this.actor = actor;
    this.document = { x, y, width: 1, height: 1 };
    this.object = this;
  }
}

// ---------- world state (rebuilt per scenario) ----------
let world;
// Fake monotonic clock backing Date.now() inside the sandbox. The engine's per-pair
// flip debounce (__flipLock) is module-global and survives across scenarios that reuse
// ids ("host"/"ally") and buff names, so we jump the clock well past FLAP_DEBOUNCE_MS
// between scenarios to expire stale flip keys; otherwise one scenario's apply/rm flip
// would suppress an identical key in the next.
let clock = 1_000_000;
function freshWorld() {
  world = { actors: new Map(), tokens: [] };
  clock += 10_000;
}
function addActor(id, name) { const a = new Actor(id, name); world.actors.set(id, a); return a; }
function addToken(id, name, actor, x = 0, y = 0) { const t = new Token(id, name, actor, x, y); world.tokens.push(t); return t; }
// Model an UNLINKED token: its actor is a SEPARATE synthetic ActorDelta object that
// shares the BASE actor's id. game.actors.get(baseId) returns the base (sidebar) actor;
// token.actor returns the synthetic one — exactly the v13 ActorDelta pitfall this fixes.
function addUnlinkedToken(tokenId, name, baseActorId, x = 0, y = 0) {
  if (!world.actors.has(baseActorId)) addActor(baseActorId, name);
  const synthetic = new Actor(baseActorId, name);
  return addToken(tokenId, name, synthetic, x, y);
}
function buff(name, { active = true, eligible = null, desc = "", flags = {} } = {}) {
  const f = JSON.parse(JSON.stringify(flags));
  if (eligible) (f[SCOPE] ??= {}).eligibleActors = eligible;
  return { name, type: "buff", system: { active, description: { value: desc }, changes: [] }, flags: f };
}

// ---------- mock Foundry globals ----------
const hooks = {};
const sandbox = {
  console,
  setTimeout, clearTimeout,
  // Audit loop registers a timer but must NOT fire mid-test — no-op interval.
  setInterval: () => 0, clearInterval: () => {},
  // Deterministic clock for the engine's flip debounce (see `clock` above).
  Date: { now: () => clock },
  Promise, JSON, Math, Array, Object, Number, String, Function, RegExp, isNaN, isFinite,
  structuredClone,
  duplicate: (x) => JSON.parse(JSON.stringify(x)),
  hasProperty: (obj, p) => { let c = obj; for (const k of p.split(".")) { if (c == null || !(k in c)) return false; c = c[k]; } return true; },
  // v13+ namespaced helpers (the macro now calls foundry.utils.* for v14 readiness)
  foundry: {
    utils: {
      duplicate: (x) => JSON.parse(JSON.stringify(x)),
      hasProperty: (obj, p) => { let c = obj; for (const k of p.split(".")) { if (c == null || !(k in c)) return false; c = c[k]; } return true; },
      getProperty: (obj, p) => { let c = obj; for (const k of p.split(".")) { if (c == null) return undefined; c = c[k]; } return c; },
      mergeObject: (a, b) => Object.assign(a, b ?? {}),
    },
  },
  ui: { notifications: { info() {}, warn() {}, error() {} } },
  ChatMessage: { create: async () => {}, getWhisperRecipients: () => [] },
  Hooks: {
    on(name, fn) { (hooks[name] ??= []).push(fn); },
    off(name, fn) { if (hooks[name]) hooks[name] = hooks[name].filter(f => f !== fn); },
    once() {},
  },
  game: {
    system: { id: "pf1" },
    user: { id: "gm1", isGM: true },
    users: Object.assign(
      [{ id: "gm1", isGM: true, active: true, name: "GM" }],
      { get(id) { return this.find(u => u.id === id); } }
    ),
    get actors() { return world.actors; }, // a Map — already has .get(id)
    socket: { emit() {}, on() {}, off() {} },
    // The engine reads a world setting when building a granted copy, so the sandbox has to
    // model one. `settings` is the registry Map the macro checks before registering, which is
    // how it survives being re-run.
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
      return {
        placeables: world.tokens,
        get: (id) => world.tokens.find(t => t.id === id),
        controlled: [],
      };
    },
    grid: {
      size: 100,
      measureDistance: (p1, p2) => Math.hypot(p1.x - p2.x, p1.y - p2.y) / 100 * 5,
      // v13 replacement the macro now prefers: distance over a waypoint path
      measurePath: (pts) => ({ distance: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) / 100 * 5 }),
    },
  },
};

// Initialize world before loading the engine: at load it seeds __lastPos by iterating
// canvas.tokens.placeables (which reads world.tokens), so world must exist first.
freshWorld();

const ctx = vm.createContext(sandbox);
vm.runInContext(SRC, ctx, { filename: "aura-distributor.js" });

const scheduleChanged = () => sandbox.game.pf1LinkedBuffs.aura.scheduleChanged();
const trackHostBuffs = hooks["updateItem"][0];          // the registered host-buff toggle handler
const fireToggle = (item, active) =>
  trackHostBuffs(item, { system: { active } }, {}, "gm1"); // userId === game.user.id
const moveToken = hooks["moveToken"][0];                // the v13 settled-coords move handler
const idle = () => sandbox.game.pf1LinkedBuffs.aura.idle(); // await queued reconcile work

// =====================================================================
// SCENARIOS
// =====================================================================
async function run() {
  // ---- A: a normal buff applied to an ally must not duplicate across reconciles ----
  console.log("\nA) No duplication on other characters across repeated reconciles");
  {
    freshWorld();
    const host = addActor("host", "Host"); const ally = addActor("ally", "Ally");
    addToken("tHost", "Host", host); addToken("tAlly", "Ally", ally);
    const hb = (await host.createEmbeddedDocuments("Item", [buff("Haste (HA)", { eligible: ["ally"] })]))[0];
    await scheduleChanged();
    await scheduleChanged();
    await scheduleChanged();
    assert(ally.items.countByName("Haste (HA)") === 1, `ally has exactly 1 "Haste (HA)" (got ${ally.items.countByName("Haste (HA)")})`);
    assert(host.items.countByName("Haste (HA)") === 1, "host still has its single source buff");
  }

  // ---- B: onlyOthers — counter stays on host, ally gets buff but NOT the counter ----
  console.log("\nB) onlyOthers: counter negates host only, others get the real buff");
  {
    freshWorld();
    const host = addActor("host", "Host"); const ally = addActor("ally", "Ally");
    addToken("tHost", "Host", host); addToken("tAlly", "Ally", ally);
    const hb = (await host.createEmbeddedDocuments("Item",
      [buff("Bless onlyothers (BL)", { eligible: ["ally"], desc: "Aura buff. onlyothers" })]))[0];
    await fireToggle(hb, true);   // simulate turning the host buff ON from the sheet
    const cName = "Bless onlyothers (BL) (Host Counter)";
    assert(host.items.countByName(cName) === 1, `host has exactly 1 counter (got ${host.items.countByName(cName)})`);
    assert(ally.items.countByName("Bless onlyothers (BL)") === 1, "ally received the real buff");
    assert(ally.items.countByName(cName) === 0, `ally did NOT receive the counter (got ${ally.items.countByName(cName)})`);

    // toggling again must not stack counters
    await fireToggle(hb, true);
    await fireToggle(hb, true);
    assert(host.items.countByName(cName) === 1, `still exactly 1 counter after re-toggles (got ${host.items.countByName(cName)})`);
    assert(ally.items.countByName(cName) === 0, "ally still has no counter after re-toggles");
  }

  // ---- C: serialization — two simultaneous toggles can't create two counters ----
  console.log("\nC) Serialized: concurrent toggles do not double-create the counter");
  {
    freshWorld();
    const host = addActor("host", "Host"); const ally = addActor("ally", "Ally");
    addToken("tHost", "Host", host); addToken("tAlly", "Ally", ally);
    const hb = (await host.createEmbeddedDocuments("Item",
      [buff("Rage onlyothers (RG)", { eligible: ["ally"], desc: "onlyothers" })]))[0];
    await Promise.all([fireToggle(hb, true), fireToggle(hb, true)]); // fire both before either resolves
    const cName = "Rage onlyothers (RG) (Host Counter)";
    assert(host.items.countByName(cName) === 1, `exactly 1 counter under concurrency (got ${host.items.countByName(cName)})`);
  }

  // ---- D: pruning — disabling the host buff removes the granted copy from the ally ----
  console.log("\nD) Pruning re-enabled: stale copies are removed");
  {
    freshWorld();
    const host = addActor("host", "Host"); const ally = addActor("ally", "Ally");
    addToken("tHost", "Host", host); addToken("tAlly", "Ally", ally);
    const hb = (await host.createEmbeddedDocuments("Item", [buff("Shield (SH)", { eligible: ["ally"] })]))[0];
    await scheduleChanged();
    assert(ally.items.countByName("Shield (SH)") === 1, "ally received the buff while host active");
    hb.system.active = false;                 // GM turns the host buff off
    await scheduleChanged();
    assert(ally.items.countByName("Shield (SH)") === 0, `ally copy removed after host disabled (got ${ally.items.countByName("Shield (SH)")})`);
  }

  // ---- E: range gating + prune-on-out-of-range ----
  console.log("\nE) Range: out-of-range allies are not added, and existing copies are pruned");
  {
    freshWorld();
    const host = addActor("host", "Host"); const near = addActor("near", "Near"); const far = addActor("far", "Far");
    addToken("tHost", "Host", host, 0, 0);
    addToken("tNear", "Near", near, 100, 0);   // 5 ft away
    addToken("tFar", "Far", far, 1000, 0);      // 50 ft away
    const hb = (await host.createEmbeddedDocuments("Item",
      [buff("Aura Bless (AB)", { eligible: ["near", "far"], desc: "Aura Range: 30" })]))[0];
    await scheduleChanged();
    assert(near.items.countByName("Aura Bless (AB)") === 1, "in-range ally got the buff");
    assert(far.items.countByName("Aura Bless (AB)") === 0, `out-of-range ally did NOT get the buff (got ${far.items.countByName("Aura Bless (AB)")})`);
  }

  // ---- F: UNLINKED recipient — turning the host buff OFF removes the copy (Bug 2) ----
  console.log("\nF) Unlinked recipient: host-off removes the copy from the token's synthetic actor");
  {
    freshWorld();
    const host = addActor("host", "Host");
    addToken("tHost", "Host", host, 0, 0);
    const allyTok = addUnlinkedToken("tAlly", "Ally", "ally", 100, 0);
    const hb = (await host.createEmbeddedDocuments("Item", [buff("Shield (SH)", { eligible: ["ally"] })]))[0];
    await scheduleChanged();
    assert(allyTok.actor.items.countByName("Shield (SH)") === 1, "unlinked ally received the buff on its synthetic actor");
    assert(world.actors.get("ally").items.countByName("Shield (SH)") === 0, "base sidebar actor never held the copy");
    hb.system.active = false;                 // GM turns the host buff off
    await scheduleChanged();
    assert(allyTok.actor.items.countByName("Shield (SH)") === 0, `host-off removed the copy from the synthetic token actor (got ${allyTok.actor.items.countByName("Shield (SH)")})`);
  }

  // ---- G: UNLINKED recipient — moving out of range prunes the copy (Bug 1) ----
  console.log("\nG) Unlinked recipient: moving out of range removes the copy from the token's synthetic actor");
  {
    freshWorld();
    const host = addActor("host", "Host");
    addToken("tHost", "Host", host, 0, 0);
    const allyTok = addUnlinkedToken("tAlly", "Ally", "ally", 100, 0); // 5 ft away, in range
    const hb = (await host.createEmbeddedDocuments("Item", [buff("Aura Bless (AB)", { eligible: ["ally"], desc: "Aura Range: 30" })]))[0];
    await scheduleChanged();
    assert(allyTok.actor.items.countByName("Aura Bless (AB)") === 1, "in-range unlinked ally got the buff");
    allyTok.document.x = 1000;                 // move to 50 ft, out of the 30 ft aura
    await scheduleChanged();
    assert(allyTok.actor.items.countByName("Aura Bless (AB)") === 0, `out-of-range copy pruned from the synthetic token actor (got ${allyTok.actor.items.countByName("Aura Bless (AB)")})`);
  }

  // ---- H: picker unschedule path — deleteGrantedCopyForActor removes the granted copy ----
  console.log("\nH) deleteGrantedCopyForActor handler removes the granted copy (picker unschedule)");
  {
    freshWorld();
    const host = addActor("host", "Host");
    addToken("tHost", "Host", host, 0, 0);
    const allyTok = addUnlinkedToken("tAlly", "Ally", "ally", 100, 0);
    const hb = (await host.createEmbeddedDocuments("Item", [buff("Bless (BL)", { eligible: ["ally"] })]))[0];
    await scheduleChanged();
    assert(allyTok.actor.items.countByName("Bless (BL)") === 1, "ally has the copy before unschedule");
    await sandbox.game.pf1LinkedBuffs.gmExec.request("deleteGrantedCopyForActor",
      { hostActorId: "host", buffName: "Bless (BL)", actorId: "ally", reason: "unscheduled" });
    assert(allyTok.actor.items.countByName("Bless (BL)") === 0, `deleteGrantedCopyForActor removed the copy (got ${allyTok.actor.items.countByName("Bless (BL)")})`);
  }

  // ---- I: hysteresis — the (range, range+HYST] band neither prunes existing nor adds new ----
  // Distance mock: hypot(px)/100*5  →  100px = 5ft. range 30 / HYST 5: band 30–35ft = 600–700px.
  console.log("\nI) Hysteresis: buffs persist in the range..range+HYST band; nothing new added there");
  {
    freshWorld();
    const host = addActor("host", "Host"); addToken("tHost", "Host", host, 0, 0);
    const allyA = addUnlinkedToken("tAllyA", "AllyA", "allyA", 100, 0);  // 5 ft — in range
    const allyB = addUnlinkedToken("tAllyB", "AllyB", "allyB", 620, 0);  // 31 ft — in the hysteresis band
    await host.createEmbeddedDocuments("Item", [buff("Aura Bless (AB)", { eligible: ["allyA", "allyB"], desc: "Aura Range: 30" })]);
    await scheduleChanged();
    assert(allyA.actor.items.countByName("Aura Bless (AB)") === 1, "in-range ally got the buff");
    assert(allyB.actor.items.countByName("Aura Bless (AB)") === 0, `ally at 31 ft (past range) was NOT added (got ${allyB.actor.items.countByName("Aura Bless (AB)")})`);
    allyA.document.x = 620;                    // drift to 31 ft — inside the band, not past range+HYST
    await scheduleChanged();
    assert(allyA.actor.items.countByName("Aura Bless (AB)") === 1, `buff persists in the band, not flapped off (got ${allyA.actor.items.countByName("Aura Bless (AB)")})`);
    allyA.document.x = 800;                    // 40 ft — clearly past range+HYST
    await scheduleChanged();
    assert(allyA.actor.items.countByName("Aura Bless (AB)") === 0, `buff pruned once past range+HYST (got ${allyA.actor.items.countByName("Aura Bless (AB)")})`);
  }

  // ---- J: movement via the v13 moveToken hook prunes an out-of-range copy ----
  console.log("\nJ) moveToken hook reconciles a moved recipient (snappy out-of-range removal)");
  {
    freshWorld();
    const host = addActor("host", "Host"); addToken("tHost", "Host", host, 0, 0);
    const allyTok = addUnlinkedToken("tAlly", "Ally", "ally", 100, 0); // 5 ft — in range
    await host.createEmbeddedDocuments("Item", [buff("Aura Bless (AB)", { eligible: ["ally"], desc: "Aura Range: 30" })]);
    await scheduleChanged();
    assert(allyTok.actor.items.countByName("Aura Bless (AB)") === 1, "recipient got the buff in range");
    allyTok.document.x = 800;                  // 40 ft — out of range
    moveToken({ object: allyTok, id: allyTok.id });
    await idle();
    assert(allyTok.actor.items.countByName("Aura Bless (AB)") === 0, `moveToken pruned the out-of-range copy (got ${allyTok.actor.items.countByName("Aura Bless (AB)")})`);
  }

  // ---- K: orphan cleanup — copies on actors the reconciler never visits ----
  // reconcileAll only walks canvas.tokens.placeables, so a recipient whose token has left the
  // scene keeps its granted copy forever. This is the accumulation a server restart does NOT
  // clear, so the sweep has to reach actors with no token at all.
  console.log("\nK) cleanupOrphans removes granted copies from actors that left the scene");
  {
    freshWorld();
    const host = addActor("host", "Host"); const ally = addActor("ally", "Ally");
    addToken("tHost", "Host", host); addToken("tAlly", "Ally", ally);
    const hb = (await host.createEmbeddedDocuments("Item", [buff("Shield (SH)", { eligible: ["ally"] })]))[0];
    await scheduleChanged();
    assert(ally.items.countByName("Shield (SH)") === 1, "ally received the buff while on the scene");

    // The ally's token leaves the scene entirely — nothing on the canvas references it now.
    world.tokens = world.tokens.filter(t => t.id !== "tAlly");
    await scheduleChanged();
    assert(ally.items.countByName("Shield (SH)") === 1,
      "reconcile leaves the off-scene copy in place (it never visits that actor)");

    // Host turns the buff off. The reconciler still cannot see the ally, so only the sweep can.
    hb.system.active = false;
    await scheduleChanged();
    const res = await sandbox.game.pf1LinkedBuffs.aura.cleanupOrphans();
    assert(ally.items.countByName("Shield (SH)") === 0,
      `cleanupOrphans removed the stale off-scene copy (got ${ally.items.countByName("Shield (SH)")})`);
    assert(res.items === 1, `cleanupOrphans reported 1 removal (got ${res.items})`);

    // A legitimately-granted copy must survive the sweep.
    // Past the flip debounce first: this scenario already used the apply key for this
    // (host, buff, ally) triple, and the clock is frozen within a scenario.
    clock += 10_000;
    hb.system.active = true;
    addToken("tAlly2", "Ally", ally);
    await scheduleChanged();
    assert(ally.items.countByName("Shield (SH)") === 1, "ally re-granted the buff on returning");
    const res2 = await sandbox.game.pf1LinkedBuffs.aura.cleanupOrphans();
    assert(ally.items.countByName("Shield (SH)") === 1,
      `sweep left the legitimate copy alone (got ${ally.items.countByName("Shield (SH)")})`);
    assert(res2.items === 0, `sweep reported no removals for a healthy scene (got ${res2.items})`);
  }

  const setLean = (v) => sandbox.game.pf1LinkedBuffs.aura.setLeanCopies(v);
  const DESC = "<p>Grants a morale bonus.</p><p>Aura Range: 30</p>";

  // ---- L: lean copies — description replaced, but range still decided by the HOST ----
  // The point of the assertion pair: the copy loses all its text, so if any range decision were
  // reading the copy instead of the host, pruning would break. It must not.
  console.log("\nL) Lean copies: description replaced, range still read from the host");
  {
    freshWorld();
    const host = addActor("host", "Host"); const ally = addActor("ally", "Ally");
    addToken("tHost", "Host", host, 0, 0);
    const allyTok = addToken("tAlly", "Ally", ally, 100, 0);   // 5 ft — in range
    const hb = (await host.createEmbeddedDocuments("Item",
      [buff("Aura Bless (AB)", { eligible: ["ally"], desc: DESC })]))[0];
    await setLean(true);
    await scheduleChanged();

    const copy = ally.items.find(i => i.name === "Aura Bless (AB)");
    const text = copy?.system?.description?.value ?? "";
    assert(!!copy, "ally received the buff in lean mode");
    assert(/Granted by Host/.test(text), `copy names its source (got "${text}")`);
    assert(!/Aura Range/.test(text), "copy carries no Aura Range control text");
    assert(/Aura Range: 30/.test(hb.system.description.value), "host description left untouched");

    allyTok.document.x = 800;                  // 40 ft — past range + hysteresis
    await scheduleChanged();
    assert(ally.items.countByName("Aura Bless (AB)") === 0,
      `lean copy still pruned when out of range (got ${ally.items.countByName("Aura Bless (AB)")})`);

    clock += 10_000;
    allyTok.document.x = 100;                  // back in range
    await scheduleChanged();
    assert(ally.items.countByName("Aura Bless (AB)") === 1, "lean copy re-granted on return");
    hb.system.active = false;
    await scheduleChanged();
    assert(ally.items.countByName("Aura Bless (AB)") === 0,
      `lean copy removed when the host buff is disabled (got ${ally.items.countByName("Aura Bless (AB)")})`);
    await setLean(false);
  }

  // ---- M: full mode strips control syntax; rebuild swaps formats without duplicating ----
  console.log("\nM) Full mode strips control syntax; rebuild swaps format in place");
  {
    freshWorld();
    const host = addActor("host", "Host"); const ally = addActor("ally", "Ally");
    addToken("tHost", "Host", host, 0, 0); addToken("tAlly", "Ally", ally, 100, 0);
    const hb = (await host.createEmbeddedDocuments("Item",
      [buff("Aura Bless (AB)", { eligible: ["ally"], desc: DESC })]))[0];
    await setLean(false);
    await scheduleChanged();

    let copy = ally.items.find(i => i.name === "Aura Bless (AB)");
    let text = copy?.system?.description?.value ?? "";
    assert(/Grants a morale bonus/.test(text), "full mode keeps the real description text");
    assert(!/Aura Range/.test(text), `full mode strips the control line (got "${text}")`);
    assert(/Aura Range: 30/.test(hb.system.description.value), "host still holds its control line");
    assert(ally.items.countByName("Aura Bless (AB)") === 1, "exactly one copy before the rebuild");

    clock += 10_000;
    await setLean(true);                       // onChange triggers rebuildGrantedCopies
    assert(ally.items.countByName("Aura Bless (AB)") === 1,
      `still exactly one copy after rebuild (got ${ally.items.countByName("Aura Bless (AB)")})`);
    copy = ally.items.find(i => i.name === "Aura Bless (AB)");
    assert(/Granted by Host/.test(copy?.system?.description?.value ?? ""),
      "rebuild converted the existing copy to lean");

    clock += 10_000;
    await setLean(false);                      // and back again
    assert(ally.items.countByName("Aura Bless (AB)") === 1, "still one copy after rebuilding back");
    copy = ally.items.find(i => i.name === "Aura Bless (AB)");
    assert(/Grants a morale bonus/.test(copy?.system?.description?.value ?? ""),
      "rebuild restored the full description");
  }

  console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}
run().catch(e => { console.error("Harness crashed:", e); process.exit(2); });
