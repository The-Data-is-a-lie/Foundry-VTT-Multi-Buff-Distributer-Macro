// Headless regression harness for scripts/reconciler.js
//
// Installs the Foundry doubles from mock-foundry.mjs, imports the REAL engine module — the
// same file Foundry loads — then drives the scenarios that were duplicating buffs / breaking
// onlyOthers and asserts on the results.
//
// Run:  node tests/aura-harness.mjs
import { installFoundryMocks, buff } from "./mock-foundry.mjs";

// Order matters: static `import` hoists, so the engine has to be pulled in dynamically AFTER
// the globals exist. It reads game/canvas the moment activate() runs.
const world = installFoundryMocks();
const engine = await import("../scripts/reconciler.js");
const overview = await import("../scripts/overview.js");

engine.registerSettings();   // what main.js does in `init`
engine.activate();           // what main.js does in `ready`

// ---------- tiny test framework ----------
let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}

// ---------- shorthands over the world + engine ----------
const { addActor, addToken, addUnlinkedToken } = world;
const freshWorld = () => world.fresh();
const scheduleChanged = () => engine.scheduleChanged();
// The registered host-buff toggle handler, reached exactly as Foundry would reach it.
const trackHostBuffs = world.handler("updateItem", 0);
const fireToggle = (item, active) =>
  trackHostBuffs(item, { system: { active } }, {}, "gm1"); // userId === game.user.id
const moveToken = world.handler("moveToken");             // the v13 settled-coords move handler
const idle = () => engine.idle();                         // await queued reconcile work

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
    await host.createEmbeddedDocuments("Item", [buff("Haste (HA)", { eligible: ["ally"] })]);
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
    await host.createEmbeddedDocuments("Item",
      [buff("Aura Bless (AB)", { eligible: ["near", "far"], desc: "Aura Range: 30" })]);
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
    await host.createEmbeddedDocuments("Item", [buff("Aura Bless (AB)", { eligible: ["ally"], desc: "Aura Range: 30" })]);
    await scheduleChanged();
    assert(allyTok.actor.items.countByName("Aura Bless (AB)") === 1, "in-range unlinked ally got the buff");
    allyTok.document.x = 1000;                 // move to 50 ft, out of the 30 ft aura
    await scheduleChanged();
    assert(allyTok.actor.items.countByName("Aura Bless (AB)") === 0, `out-of-range copy pruned from the synthetic token actor (got ${allyTok.actor.items.countByName("Aura Bless (AB)")})`);
  }

  // ---- H: picker unschedule path — the broker's unschedule removes the granted copy ----
  console.log("\nH) the unschedule intent removes the granted copy (picker remove-target)");
  {
    freshWorld();
    const host = addActor("host", "Host");
    addToken("tHost", "Host", host, 0, 0);
    const allyTok = addUnlinkedToken("tAlly", "Ally", "ally", 100, 0);
    await host.createEmbeddedDocuments("Item", [buff("Bless (BL)", { eligible: ["ally"] })]);
    await scheduleChanged();
    assert(allyTok.actor.items.countByName("Bless (BL)") === 1, "ally has the copy before unschedule");
    const res = await engine.request("unschedule",
      { hostActorId: "host", buffName: "Bless (BL)", actorId: "ally" });
    assert(allyTok.actor.items.countByName("Bless (BL)") === 0, `unschedule removed the copy (got ${allyTok.actor.items.countByName("Bless (BL)")})`);
    assert(res.removed === 1, `and reports how many it removed (got ${JSON.stringify(res)})`);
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
    const res = await engine.sweepOrphans();
    assert(ally.items.countByName("Shield (SH)") === 0,
      `cleanupOrphans removed the stale off-scene copy (got ${ally.items.countByName("Shield (SH)")})`);
    assert(res.items === 1, `cleanupOrphans reported 1 removal (got ${res.items})`);

    // A legitimately-granted copy must survive the sweep.
    // Past the flip debounce first: this scenario already used the apply key for this
    // (host, buff, ally) triple, and the clock is frozen within a scenario.
    world.advanceClock(10_000);
    hb.system.active = true;
    addToken("tAlly2", "Ally", ally);
    await scheduleChanged();
    assert(ally.items.countByName("Shield (SH)") === 1, "ally re-granted the buff on returning");
    const res2 = await engine.sweepOrphans();
    assert(ally.items.countByName("Shield (SH)") === 1,
      `sweep left the legitimate copy alone (got ${ally.items.countByName("Shield (SH)")})`);
    assert(res2.items === 0, `sweep reported no removals for a healthy scene (got ${res2.items})`);
  }

  const setLean = (v) => engine.setLeanCopies(v);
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

    world.advanceClock(10_000);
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

    world.advanceClock(10_000);
    await setLean(true);                       // onChange triggers rebuildGrantedCopies
    assert(ally.items.countByName("Aura Bless (AB)") === 1,
      `still exactly one copy after rebuild (got ${ally.items.countByName("Aura Bless (AB)")})`);
    copy = ally.items.find(i => i.name === "Aura Bless (AB)");
    assert(/Granted by Host/.test(copy?.system?.description?.value ?? ""),
      "rebuild converted the existing copy to lean");

    world.advanceClock(10_000);
    await setLean(false);                      // and back again
    assert(ally.items.countByName("Aura Bless (AB)") === 1, "still one copy after rebuilding back");
    copy = ally.items.find(i => i.name === "Aura Bless (AB)");
    assert(/Grants a morale bonus/.test(copy?.system?.description?.value ?? ""),
      "rebuild restored the full description");
  }

  // ---- N: lifecycle — activate() is idempotent and deactivate() really unsubscribes ----
  // The engine used to unhook a stash of handlers on every load because re-running the macro
  // double-registered. A module imports once, so the guarantee now has to come from activate()
  // itself — and this is the test that says so.
  console.log("\nN) Lifecycle: activate is idempotent, deactivate unsubscribes");
  {
    freshWorld();
    const before = world.hooks["moveToken"].length;
    engine.activate();                          // already active — must be a no-op
    assert(world.hooks["moveToken"].length === before, `re-activating registered no second handler (got ${world.hooks["moveToken"].length})`);
    assert(engine.stats().active === true, "stats reports the engine as active");

    engine.deactivate();
    assert((world.hooks["moveToken"] ?? []).length === 0, `deactivate removed the move handler (got ${(world.hooks["moveToken"] ?? []).length})`);
    assert((world.hooks["updateItem"] ?? []).length === 0, "deactivate removed both updateItem handlers");
    assert(engine.stats().active === false, "stats reports the engine as inactive");

    engine.activate();                          // put it back for anything that follows
    assert(world.hooks["moveToken"].length === before, "re-activating after deactivate restores exactly one handler");
  }

  // ---- O: the one setting that migrates out of the system's namespace ----
  // Once the macro stops running nothing registers `pf1.pf1AuraLeanCopies`, so reading it the
  // normal way throws. The migration has to go to the persisted record instead, and it has to
  // run exactly once per world however many times a GM reloads.
  console.log("\nO) Settings migration: the macro's lean-copies value carries over, once");
  {
    freshWorld();
    assert(engine.getLeanCopies() === false, "module setting starts at its default");
    world.setLegacySetting("pf1.pf1AuraLeanCopies", "true");   // stored JSON, as Foundry keeps it

    const first = await engine.migrateSettings();
    assert(first.migrated === true, `first run reports a migration (got ${JSON.stringify(first)})`);
    assert(engine.getLeanCopies() === true, "the macro's value is now the module's value");

    // Someone re-ticks the checkbox off; a later reload must not resurrect the old value.
    await engine.setLeanCopies(false);
    const second = await engine.migrateSettings();
    assert(second.migrated === false, `second run is a no-op (got ${JSON.stringify(second)})`);
    assert(engine.getLeanCopies() === false, "the user's later choice survives a reload");
  }

  // ---- P: the live-schedules read model, and revoking from it ----
  // This is the backstop for "nothing can be distributed without being visible somewhere": the
  // picker shows one host and needs you to know which host to look at, this shows the world.
  console.log("\nP) liveSchedules lists every distribution, and a revoke really removes it");
  {
    freshWorld();
    const host = addActor("host", "Host");
    const other = addActor("other", "Other Host");
    const ally = addActor("ally", "Ally");
    const ally2 = addActor("ally2", "Ally Two");
    addToken("tHost", "Host", host, 0, 0);
    addToken("tOther", "Other Host", other, 100, 0);
    addToken("tAlly", "Ally", ally, 100, 0);
    addToken("tAlly2", "Ally Two", ally2, 200, 0);

    const hb = (await host.createEmbeddedDocuments("Item",
      [buff("(HOST) Bless", { eligible: ["ally", "ally2"], desc: "Aura Range: 30" })]))[0];
    await other.createEmbeddedDocuments("Item",
      [buff("(OTHER) Haste", { eligible: ["ally"] })]);
    // Not a schedule: an unscheduled buff, and a counter the engine generated.
    await host.createEmbeddedDocuments("Item", [buff("(HOST) Private", {})]);
    await host.createEmbeddedDocuments("Item",
      [buff("(HOST) Bless (Host Counter)", { flags: { world: { counterOf: hb.id } } })]);
    await scheduleChanged();

    let view = overview.liveSchedules();
    assert(view.schedules.length === 2, `two schedules across two hosts (got ${view.schedules.length})`);
    assert(view.schedules.every(s => s.buffName !== "(HOST) Private"), "an unscheduled buff is not a schedule");
    assert(view.schedules.every(s => !s.buffName.includes("Host Counter")), "an engine counter is not a schedule");

    const blessRow = view.schedules.find(s => s.buffName === "(HOST) Bless");
    assert(blessRow.hostName === "Host", `the row names its host (got ${blessRow.hostName})`);
    assert(blessRow.range === 30, `and its range (got ${blessRow.range})`);
    assert(blessRow.recipients.length === 2, `and who is scheduled (got ${blessRow.recipients.length})`);
    assert(blessRow.recipients.map(r => r.name).sort().join(",") === "Ally,Ally Two",
      "recipients are resolved to names, not left as ids");
    assert(blessRow.live === 2, `and how many copies are actually out there (got ${blessRow.live})`);
    assert(view.grantedCopies === 3, `total granted copies across the world (got ${view.grantedCopies})`);

    // Revoke: clear the schedule AND take back the copies it handed out.
    await engine.request("setSchedule", { hostActorId: "host", buffId: blessRow.buffId, eligibleIds: [] });
    for (const r of blessRow.recipients) {
      await engine.request("unschedule", { hostActorId: "host", buffName: blessRow.buffName, actorId: r.id });
    }
    await scheduleChanged();

    view = overview.liveSchedules();
    assert(view.schedules.length === 1, `the revoked schedule is gone (got ${view.schedules.length})`);
    assert(ally.items.countByName("(HOST) Bless") === 0, "and its copy was removed from the first recipient");
    assert(ally2.items.countByName("(HOST) Bless") === 0, "and from the second");
    assert(ally.items.countByName("(OTHER) Haste") === 1, "the OTHER host's unrelated schedule is untouched");
  }

  console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}
run().catch(e => { console.error("Harness crashed:", e); process.exit(2); });
