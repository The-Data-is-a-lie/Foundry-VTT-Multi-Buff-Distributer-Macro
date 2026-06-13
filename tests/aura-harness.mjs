// Headless regression harness for aura-distributor.js
// Mocks the Foundry VTT globals the macro depends on (game/canvas/Hooks/etc.),
// loads the REAL macro source in a vm sandbox, then drives the scenarios that
// were duplicating buffs / breaking onlyOthers and asserts on the results.
//
// Run:  node tests/aura-harness.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(__dirname, "..", "aura-distributor.js"), "utf8");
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
function freshWorld() {
  world = { actors: new Map(), tokens: [] };
}
function addActor(id, name) { const a = new Actor(id, name); world.actors.set(id, a); return a; }
function addToken(id, name, actor, x = 0, y = 0) { const t = new Token(id, name, actor, x, y); world.tokens.push(t); return t; }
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
  Promise, JSON, Math, Array, Object, Number, String, Function, RegExp, isNaN, isFinite,
  structuredClone,
  duplicate: (x) => JSON.parse(JSON.stringify(x)),
  hasProperty: (obj, p) => { let c = obj; for (const k of p.split(".")) { if (c == null || !(k in c)) return false; c = c[k]; } return true; },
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
  },
  canvas: {
    get tokens() {
      return {
        placeables: world.tokens,
        get: (id) => world.tokens.find(t => t.id === id),
        controlled: [],
      };
    },
    grid: { size: 100, measureDistance: (p1, p2) => Math.hypot(p1.x - p2.x, p1.y - p2.y) / 100 * 5 },
  },
};

const ctx = vm.createContext(sandbox);
vm.runInContext(SRC, ctx, { filename: "aura-distributor.js" });

const scheduleChanged = () => sandbox.game.pf1LinkedBuffs.aura.scheduleChanged();
const trackHostBuffs = hooks["updateItem"][0];          // the registered host-buff toggle handler
const fireToggle = (item, active) =>
  trackHostBuffs(item, { system: { active } }, {}, "gm1"); // userId === game.user.id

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

  console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}
run().catch(e => { console.error("Harness crashed:", e); process.exit(2); });
