// Performance harness for scripts/reconciler.js
//
// Companion to aura-harness.mjs: that one asserts CORRECTNESS, this one asserts COST.
// It imports the REAL engine module against the same Foundry doubles, but with the
// instrumented installer, so every expensive operation the engine performs is counted:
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
import { installFoundryMocks, resetCounters, realConsole, C, Actor, Token } from "./mock-foundry.mjs";

const SCOPE = "world";
const BASELINE_ONLY = process.argv.includes("--baseline");

// Scene shape. TOKENS-1 recipients are packed into a block well inside a 60 ft aura, so
// every recipient is genuinely eligible — this is the worst realistic case, not a toy.
const TOKENS = 30;
const BUFFS = 100;
const OTHER_ITEMS = 60;   // unrelated feats/features each recipient already carries
const AUDIT_MS = 700;     // must match AUDIT_INTERVAL_MS in the engine

// Reporting goes through the console captured before the instrumented one replaced it —
// otherwise the harness's own output would be counted as engine logging, and swallowed.
const out = (...a) => realConsole.log(...a);

// Globals first, engine second: static `import` hoists, so the engine has to come in dynamically.
const world = installFoundryMocks({ instrumented: true });
const engine = await import("../scripts/reconciler.js");
engine.registerSettings();
engine.activate();

// A long HTML description makes the Aura Range regex strip cost what it really costs.
const LONG_DESC = "<p>" + "<em>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</em> ".repeat(40) +
  "</p><p>Aura Range: 60</p>";
// 491 B — the measured MEAN description length of the real buffs in worlds/development.
// Used for the payload comparison so that number reflects this world rather than a fixture.
const REAL_DESC = "<p>" + "<em>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</em> ".repeat(7) +
  "</p><p>Aura Range: 60</p>";

const trackHostBuffs = world.handler("updateItem", 0);
const idle = () => engine.reconcileIdle();
const auditTick = () => engine.auditTick();
// __flipLock used to be read out of the vm context with `vm.runInContext("__flipLock.size")`,
// which real ESM has no equivalent for. It is a shipped API now — see engine.stats().
const flipLockSize = () => engine.stats().flipLock;

// ---------- scene construction ----------
let hostBuffs = [];
async function buildScene({ active, desc = LONG_DESC }) {
  world.fresh();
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
  world.advanceClock(2_000);   // expire any flip-debounce keys carried over from a previous scenario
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
  out(`PERF HARNESS — ${TOKENS} tokens, ${BUFFS} host buffs, ${TOKENS - 1} recipients in range, ${OTHER_ITEMS} unrelated items each\n`);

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
  budget("Aura Range re-parses during burst", burst.descParse, 2_000, "parse once per buff per pass");
  budget("new Function compiles during burst", burst.compiles, BUFFS, "one per distinct formula");
  budget("console.log during burst", burst.logs, 0, "DEBUG off");
  // One refresh per actor that actually changed — never one per write, and never zero (a
  // suppressed render with no follow-up would leave an open sheet stale).
  budget("sheet renders during burst", burst.renders, TOKENS - 1, "one refresh per touched actor");

  // ---- 2. Steady state: one settled audit tick ----
  // Warm up first: the very first tick after a change has a fingerprint to update (and may be
  // the periodic unconditional sweep). We want the cost of the TYPICAL tick, which is the one
  // that repeats every AUDIT_MS all session long.
  world.advanceClock(2_000);
  await auditTick();
  world.advanceClock(2_000);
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
  world.advanceClock(2_000);
  resetCounters();
  t0 = performance.now();
  await engine.force();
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
    world.advanceClock(2_000);
    await auditTick();          // absorb the fingerprint update caused by the change above
    world.advanceClock(2_000);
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
    world.advanceClock(10_000);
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
    await engine.setLeanCopies(lean);
    world.advanceClock(2_000);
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
  await engine.setLeanCopies(false);

  const leanPct = full.bytes ? (100 * lean.bytes / full.bytes) : 100;
  budget("lean payload as % of full", Number(leanPct.toFixed(1)), 50,
    "lean copies must at least halve what crosses the socket");
  budget("items granted, lean vs full", Math.abs(lean.items - full.items), 0,
    "lean mode must change bytes, never which buffs land");

  // ---------- output ----------
  out("BUDGETS  (advisory rows are timings — reported, never gating)");
  const w = Math.max(...rows.map(r => r.metric.length));
  for (const r of rows) {
    const mark = r.advisory ? (r.ok ? "· " : "⚠ ") : (r.ok ? "✅" : "❌");
    out(`  ${mark} ${r.metric.padEnd(w)}  ${fmt(r.measured).padStart(11)}  (${r.advisory ? "guide" : "budget"} ${fmt(r.target)})${r.note ? "  — " + r.note : ""}`);
  }

  out(`\nFLATNESS CURVE (cost of one IDLE tick as buffs go live)`);
  out(`  live buffs   ms/tick   items walked   measurePath   % of GM thread @${AUDIT_MS}ms`);
  for (const p of curve) {
    out(`  ${String(p.live).padStart(10)}${p.ms.toFixed(3).padStart(10)}${fmt(p.walked).padStart(15)}${fmt(p.measure).padStart(14)}${(p.ms * 100 / AUDIT_MS).toFixed(3).padStart(18)}%`);
  }
  out(`  -> ratio @100 vs @0 buffs: ${flatRatio.toFixed(1)}x  (want <= 3x, i.e. flat)`);

  out(`\nSESSION STATE`);
  out(`  __flipLock: ${fmt(flipStart)} entries -> ${fmt(flipEnd)} after 5 scene changes`);
  out(`  recipients carried ${recipientItems} items each after the burst`);
  out(`  burst wall time: ${burst.ms.toFixed(0)} ms (mock DB; real Foundry adds PF1 applyChanges per write)`);

  out(`\n${"=".repeat(62)}`);
  if (BASELINE_ONLY) {
    out(`BASELINE RECORDED — ${failures} of ${rows.length} budgets currently unmet\n`);
    process.exit(0);
  }
  const gating = rows.filter(r => !r.advisory).length;
  out(`RESULT: ${gating - failures} of ${gating} gating budgets met, ${failures} unmet\n`);
  process.exit(failures ? 1 : 0);
}
run().catch(e => { realConsole.error("Perf harness crashed:", e); process.exit(2); });
