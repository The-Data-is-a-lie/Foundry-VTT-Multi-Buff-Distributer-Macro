// Shared Foundry doubles for the headless harnesses.
//
// Both harnesses used to carry their own ~200-line copy of this and load the engine into a
// `node:vm` sandbox. The sandbox existed for exactly one reason: the engine had top-level side
// effects (registering a setting, registering hooks, seeding positions from the canvas, starting
// the audit timer), so it could not simply be imported. Those are now behind
// `registerSettings()` / `activate()`, which means the harnesses can `import()` the real module
// — the same file Foundry loads, with real ESM semantics — and the sandbox has nothing left to do.
//
// The one trap is import order: static `import` hoists, so the globals must be installed BEFORE
// the engine module is evaluated. Every caller therefore does:
//
//     import { installFoundryMocks } from "./mock-foundry.mjs";
//     const world = installFoundryMocks();
//     const engine = await import("../scripts/reconciler.js");   // dynamic, i.e. after
//
// `instrumented: true` additionally counts compiles and silences (and counts) console output;
// the document doubles always count, since the counters are free when nobody reads them.

/** The console as it was before installFoundryMocks() replaced it. Harnesses report through this. */
export const realConsole = globalThis.console;

/** Every expensive operation the engine can perform, counted. */
export const C = {
  writes: 0, createCalls: 0, deleteCalls: 0, itemsCreated: 0,
  measure: 0, descParse: 0, compiles: 0, scans: 0, walked: 0, logs: 0, renders: 0, payload: 0,
};
export const resetCounters = () => Object.keys(C).forEach(k => (C[k] = 0));

// ---------- mock document model ----------
let _idc = 0;

export class Item {
  constructor(data, parent) {
    this._id = data._id || `item-${++_idc}`;
    this.id = this._id;
    this.name = data.name;
    this.type = data.type;
    this.flags = data.flags || {};
    this.sort = data.sort;
    this.parent = parent;
    this._system = data.system || {};
    // Counting description reads is how we detect the Aura Range regex being re-parsed per
    // pair-check instead of once per buff. The proxy is transparent otherwise.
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

export class ItemCollection {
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
  // Direct iteration is charged too, otherwise rewriting `items.filter(...)` as `for (const i of
  // items)` would silently zero the counter without doing less work.
  [Symbol.iterator]() { C.scans++; C.walked += this._m.size; return this._m.values(); }
}

export class Actor {
  constructor(id, name) {
    this.id = id; this.name = name; this.items = new ItemCollection();
    // A sheet that is OPEN, so render suppression is observable. Foundry re-renders an open
    // sheet on every embedded write unless {render: false} is passed — the mock does the same,
    // which is what lets a harness prove the engine suppresses and then refreshes once.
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

export class Token {
  constructor(id, name, actor, x = 0, y = 0) {
    this.id = id; this.name = name; this.actor = actor;
    this.document = { x, y, width: 1, height: 1, elevation: 0 };
    this.object = this;
  }
}

// ---------- the installer ----------
const RealFunction = Function;

/**
 * Assign the Foundry globals the engine reads, and return the mutable world behind them.
 * Call before importing the engine.
 */
export function installFoundryMocks({ instrumented = false } = {}) {
  const hooks = {};

  const world = {
    actors: new Map(),
    tokens: [],
    hooks,
    C,
    resetCounters,
    // Deterministic clock backing Date.now(). The engine's per-pair flip debounce (__flipLock)
    // is module-global and survives across scenarios that reuse ids and buff names, so harnesses
    // jump the clock past FLAP_DEBOUNCE_MS between scenarios to expire stale flip keys.
    clock: 1_000_000,
    advanceClock(ms) { world.clock += ms; },
    fresh() { world.actors = new Map(); world.tokens = []; world.clock += 10_000; },
    addActor(id, name) { const a = new Actor(id, name); world.actors.set(id, a); return a; },
    addToken(id, name, actor, x = 0, y = 0) {
      const t = new Token(id, name, actor, x, y); world.tokens.push(t); return t;
    },
    // Model an UNLINKED token: its actor is a SEPARATE synthetic ActorDelta object that shares
    // the BASE actor's id. game.actors.get(baseId) returns the base (sidebar) actor;
    // token.actor returns the synthetic one — exactly the v13 ActorDelta pitfall the engine fixes.
    addUnlinkedToken(tokenId, name, baseActorId, x = 0, y = 0) {
      if (!world.actors.has(baseActorId)) world.addActor(baseActorId, name);
      const synthetic = new Actor(baseActorId, name);
      return world.addToken(tokenId, name, synthetic, x, y);
    },
    /** Invoke every handler registered for a hook, in registration order. */
    fire(name, ...args) { return (hooks[name] ?? []).map(fn => fn(...args)); },
    /** The first handler registered for a hook — how harnesses reach a specific one. */
    handler(name, index = 0) { return hooks[name]?.[index]; },
    /** Plant a persisted setting record for a key nobody registers (i.e. a macro leftover). */
    setLegacySetting(key, value) { globalThis.game.settings.storage.get("world").put(key, value); },
  };

  globalThis.Hooks = {
    on(name, fn) { (hooks[name] ??= []).push(fn); },
    off(name, fn) { if (hooks[name]) hooks[name] = hooks[name].filter(f => f !== fn); },
    once(name, fn) { (hooks[name] ??= []).push(fn); },
  };

  globalThis.ui = { notifications: { info() {}, warn() {}, error() {} } };
  globalThis.ChatMessage = { create: async () => {}, getWhisperRecipients: () => [] };

  // Roll, to the extent scripts/roll-eval.js uses it. Not a dice engine — just the two statics
  // that turn "floor(@abilities.wis.mod / 2)" into a number against a given roll data object.
  // Required rather than optional: resolveFormulas runs inside the reconcile path, so aura- and
  // perf-harness reach it too.
  class MockRoll {
    /** Foundry leaves an unknown @path in place when `missing` is undefined; so do we. */
    static replaceFormulaData(formula, data, { missing } = {}) {
      return String(formula).replace(/@([\w.]+)/g, (match, path) => {
        let cur = data;
        for (const k of path.split(".")) {
          if (cur === undefined || cur === null) return missing === undefined ? match : String(missing);
          cur = cur[k];
        }
        if (cur === undefined || cur === null) return missing === undefined ? match : String(missing);
        return String(cur);
      });
    }

    /**
     * PF1's RollPF.safeRollSync (module/dice/roll.mjs:26-69). Never throws: on failure it returns
     * a "0" roll with `.err` set, and it also sets `.err` when a value was replaced with null.
     * Its presence is how scripts/roll-eval.js recognises RollPF among CONFIG.Dice.rolls, so the
     * capability lookup is exercised here rather than bypassed.
     *
     * The real one accepts dice terms; this stand-in reports them as unrollable, which is enough
     * — the distributor only ever asks it to collapse a formula that has no host left in it, and
     * a formula it cannot collapse simply keeps its text.
     */
    static safeRollSync(formula, rollData = {}, context, { suppressError = false } = {}, evalOpts = {}) {
      const text = MockRoll.replaceFormulaData(String(formula), rollData ?? {}, {});
      const roll = { total: 0, err: undefined, formula: text };
      if (text.includes("@")) { roll.err = new Error("This formula had a value replaced with null."); return roll; }
      try {
        roll.total = MockRoll.safeEval(text);
        if (typeof roll.total !== "number" || !isFinite(roll.total)) roll.err = new Error("non-numeric total");
      } catch (err) {
        roll.total = 0;
        roll.err = err;
      }
      return roll;
    }

    /**
     * Foundry's safeEval evaluates against a restricted Math-only scope and throws on anything
     * else. The character gate here is what stands in for that sandbox: identifiers are allowed
     * only when they name a function on this whitelist.
     */
    static safeEval(expression) {
      const expr = String(expression).trim();
      const allowed = ["floor", "ceil", "round", "abs", "min", "max", "sign", "sqrt", "pow", "clamped", "clamp"];
      const identifiers = expr.match(/[a-zA-Z_][\w]*/g) ?? [];
      for (const id of identifiers) {
        if (!allowed.includes(id)) throw new Error(`safeEval: unsupported identifier "${id}"`);
      }
      if (!/^[0-9+\-*/%(),.\s a-zA-Z_]*$/.test(expr)) throw new Error("safeEval: unsupported characters");
      const clamped = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
      // Unqualified `Function` on purpose: it resolves through the global scope chain at call
      // time, so the instrumented wrapper installed below counts this compile without being
      // mentioned here. Counting it explicitly as well would double every formula.
      // eslint-disable-next-line no-new-func
      const fn = new Function("floor", "ceil", "round", "abs", "min", "max", "sign", "sqrt", "pow",
        "clamped", "clamp", `"use strict"; return (${expr});`);
      return fn(Math.floor, Math.ceil, Math.round, Math.abs, Math.min, Math.max, Math.sign,
        Math.sqrt, Math.pow, clamped, clamped);
    }
  }
  globalThis.Roll = MockRoll;
  // PF1 registers RollPF with CONFIG.Dice.rolls.unshift(RollPF); roll-eval.js finds it by looking
  // for a safeRollSync, so it has to be reachable the same way here.
  globalThis.CONFIG = { Dice: { rolls: [MockRoll] }, debug: { roll: false } };

  // v13+ namespaced helpers (the engine calls foundry.utils.* for v14 readiness).
  globalThis.foundry = {
    dice: { Roll: MockRoll },
    utils: {
      duplicate: (x) => JSON.parse(JSON.stringify(x)),
      hasProperty: (o, p) => { let c = o; for (const k of p.split(".")) { if (c == null || !(k in c)) return false; c = c[k]; } return true; },
      getProperty: (o, p) => { let c = o; for (const k of p.split(".")) { if (c == null) return undefined; c = c[k]; } return c; },
      mergeObject: (a, b) => Object.assign(a, b ?? {}),
      randomID: (() => { let n = 0; return () => `rid${String(++n).padStart(13, "0")}`; })(),
    },
  };

  globalThis.game = {
    system: { id: "pf1" },
    user: { id: "gm1", isGM: true },
    // Object.defineProperties, not Object.assign: assign would *invoke* the activeGM getter
    // while copying it, and copy the value instead of the accessor.
    users: Object.defineProperties(
      [{ id: "gm1", isGM: true, active: true, name: "GM", isSelf: true }],
      {
        get: { value(id) { return this.find(u => u.id === id); } },
        // Core designates exactly one active GM to perform world-mutating work. The broker
        // elects off this, so the mock has to model it.
        activeGM: { get() { return this.find(u => u.isGM && u.active) ?? null; } },
      }
    ),
    get actors() { return world.actors; },   // a Map — already has .get(id)
    socket: { emit() {}, on() {}, off() {} },
    modules: { get: () => undefined },
    // The engine reads a world setting when building a granted copy, so the mock has to model
    // one. Registering the same key twice throws, exactly as Foundry does — which is the point:
    // the engine no longer guards against it, so a double registration must be visible.
    settings: {
      settings: new Map(),
      _values: new Map(),
      // The persisted store, which holds records for keys nobody registers any more — the only
      // way to read a setting left behind by the macro version.
      storage: new Map([["world", {
        _recs: new Map(),
        getSetting(key) { return this._recs.get(key); },
        put(key, value) { this._recs.set(key, { key, value }); },
      }]]),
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
  };

  globalThis.canvas = {
    get tokens() {
      return {
        placeables: world.tokens,
        get: (id) => world.tokens.find(t => t.id === id),
        controlled: [],
      };
    },
    grid: {
      size: 100,
      measureDistance: (p1, p2) => { C.measure++; return Math.hypot(p1.x - p2.x, p1.y - p2.y) / 100 * 5; },
      // v13 replacement the engine prefers: distance over a waypoint path.
      measurePath: (pts) => { C.measure++; return { distance: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) / 100 * 5 }; },
    },
  };

  // The audit timer must never fire mid-test; the harnesses call engine.auditTick() themselves so
  // they measure exactly one tick. setTimeout stays real — the reconcile coalescer needs it.
  globalThis.setInterval = () => 0;
  globalThis.clearInterval = () => {};

  // Deterministic clock. Patching the method rather than replacing the Date constructor keeps
  // `new Date()` working for anything else that wants it.
  Date.now = () => world.clock;

  if (instrumented) {
    // An unqualified `Function` inside a module resolves through the global scope chain at call
    // time, so the engine's formula compiler goes through this wrapper.
    globalThis.Function = function (...a) { C.compiles++; return RealFunction(...a); };
    globalThis.console = { log(...a) { C.logs++; void a; }, warn() {}, error() {} };
  }

  return world;
}

/** Build a host-buff document. `eligible` writes the schedule flag the engine keys off. */
export function buff(name, { active = true, eligible = null, desc = "", flags = {}, scope = "world" } = {}) {
  const f = JSON.parse(JSON.stringify(flags));
  if (eligible) (f[scope] ??= {}).eligibleActors = eligible;
  return { name, type: "buff", system: { active, description: { value: desc }, changes: [] }, flags: f };
}
