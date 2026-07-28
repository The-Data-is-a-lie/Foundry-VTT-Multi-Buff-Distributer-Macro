// Tests for scripts/schedule-writes.js — the sequence every schedule write goes through.
//
// This is the code that mutates other people's characters, and until it was extracted from the
// picker's Dialog closure no harness could reach it: the only way to exercise a failed save was to
// arrange for a real one, in a real session, with a real GM disconnecting at the right moment.
//
// The transport is injected, so every failure the broker can produce is a plain function that
// throws. Nothing here touches a socket, a Dialog or a DOM.
//
// Run:  node tests/schedule-writes-harness.mjs
import { installFoundryMocks } from "./mock-foundry.mjs";

// schedule-writes.js imports the reconciler for the real transport, and the reconciler reads
// game/canvas — so the globals have to exist before the dynamic import, exactly as in
// aura-harness.mjs. The injected fakes below mean the real transport is never actually called.
installFoundryMocks();
const { applySchedule } = await import("../scripts/schedule-writes.js");

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}
const eq = (a, b, msg) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)})`);

/**
 * A recording transport. `setSchedule` echoes back what it was sent — the honest GM — unless
 * `readBack` overrides the answer or `throwOn` makes that action fail.
 */
function transport({ readBack, throwOn } = {}) {
  const calls = [];
  const applied = [];
  return {
    calls,
    applied,
    request: async (action, data) => {
      calls.push({ action, data });
      if (throwOn?.[action]) throw throwOn[action];
      if (action === "setSchedule") return readBack ? readBack(data) : (data.eligibleIds ?? []);
      return { removed: 1 };
    },
    scheduleChanged: async (data) => {
      applied.push(data);
      if (throwOn?.scheduleChanged) throw throwOn.scheduleChanged;
      return { ok: true };
    },
  };
}

const err = (name, message) => { const e = new Error(message); e.name = name; return e; };

// =====================================================================
console.log("\nschedule-writes — the happy path");
{
  const t = transport();
  const { failures, saved, errors } = await applySchedule("hostA", {
    setSchedule: [
      { buffId: "b1", buffName: "(CHAD) Buff #3", eligibleIds: ["a1", "a2"] },
      { buffId: "b2", buffName: "(STATS) Test Buff", eligibleIds: [] },
    ],
    unschedule: [{ buffName: "(CHAD) Buff #3", actorId: "a9" }],
  }, { hostTokenId: "tok1", request: t.request, scheduleChanged: t.scheduleChanged });

  assert(failures === 0, "a clean run reports no failures");
  eq(errors, [], "and no errors");
  eq(saved, [{ buffId: "b1", eligibleIds: ["a1", "a2"] }, { buffId: "b2", eligibleIds: [] }],
    "every confirmed write is reported back for the caller to mark saved");
  eq(t.calls[0], { action: "setSchedule", data: { hostActorId: "hostA", buffId: "b1", eligibleIds: ["a1", "a2"] } },
    "the setSchedule payload is the broker's own vocabulary");
  eq(t.calls[2], { action: "unschedule", data: { hostActorId: "hostA", buffName: "(CHAD) Buff #3", actorId: "a9" } },
    "removals go out after the writes");
  eq(t.applied, [{ hostTokenId: "tok1" }], "one reconcile at the end, around the host token");
}

console.log("\nschedule-writes — a write that did not persist");
{
  // The GM wrote, and came back holding something else: the buff was renamed or deleted under us,
  // or another client wrote the same buff meanwhile.
  const t = transport({ readBack: (d) => d.buffId === "b1" ? ["a1"] : (d.eligibleIds ?? []) });
  const { failures, saved, errors } = await applySchedule("hostA", {
    setSchedule: [
      { buffId: "b1", buffName: "Partly Saved", eligibleIds: ["a1", "a2"] },
      { buffId: "b2", buffName: "Fine", eligibleIds: ["a3"] },
    ],
    unschedule: [{ buffName: "Fine", actorId: "a4" }],
  }, { request: t.request, scheduleChanged: t.scheduleChanged });

  assert(failures === 1, "the mismatch is one failure");
  eq(errors[0], { kind: "verify", buffId: "b1", buffName: "Partly Saved", sent: 2, readBack: 1 },
    "and it says what was sent versus what came back");
  eq(saved, [{ buffId: "b2", eligibleIds: ["a3"] }],
    "the unverified write is NOT reported saved, so the picker leaves it staged and dirty");
  assert(t.calls.some(c => c.action === "unschedule"), "one bad write does not abort the rest of the batch");
  assert(t.applied.length === 1, "and the reconcile still runs");
}

console.log("\nschedule-writes — the transport itself failing");
{
  const t = transport({ throwOn: { setSchedule: err("NoActiveGM", 'no GM is connected, so "setSchedule" cannot be performed') } });
  const { failures, saved, errors } = await applySchedule("hostA", {
    setSchedule: [{ buffId: "b1", buffName: "Bless", eligibleIds: ["a1"] }],
    unschedule: [],
  }, { request: t.request, scheduleChanged: t.scheduleChanged });

  assert(failures === 1, "no GM connected is a failure, not a silent success");
  eq(errors[0].kind, "save", "reported as a save failure");
  assert(/no GM is connected/.test(errors[0].message), "carrying the broker's own message");
  eq(saved, [], "nothing is marked saved");
}

{
  const t = transport({ throwOn: { unschedule: err("Timeout", "timed out") } });
  const { failures, errors } = await applySchedule("hostA", {
    setSchedule: [],
    unschedule: [{ buffName: "Bless", actorId: "a7" }],
  }, { request: t.request, scheduleChanged: t.scheduleChanged });

  assert(failures === 1, "a failed removal is a failure");
  eq(errors[0].kind, "remove", "reported as a removal failure");
  eq(errors[0].actorId, "a7", "naming the recipient it could not be removed from");
}

{
  const t = transport({ throwOn: { scheduleChanged: err("Timeout", "timed out") } });
  const { failures, saved, errors } = await applySchedule("hostA", {
    setSchedule: [{ buffId: "b1", buffName: "Bless", eligibleIds: ["a1"] }],
  }, { request: t.request, scheduleChanged: t.scheduleChanged });

  assert(failures === 1, "a failed reconcile pass is a failure");
  eq(errors[0].kind, "apply", "reported as an apply failure");
  eq(saved, [{ buffId: "b1", eligibleIds: ["a1"] }],
    "but the write that DID persist is still reported saved — it happened, whatever the pass did");
}

console.log("\nschedule-writes — the revoke shape");
{
  // What the live-schedules panel sends. It used to skip the read-back entirely and announce
  // success on the strength of nothing having thrown.
  const row = { hostActorId: "hostA", buffId: "b1", buffName: "(COUNTER) Aid Another",
                recipients: [{ id: "a1" }, { id: "a2" }] };
  const intents = {
    setSchedule: [{ buffId: row.buffId, buffName: row.buffName, eligibleIds: [] }],
    unschedule: row.recipients.map(r => ({ buffName: row.buffName, actorId: r.id })),
  };

  const ok = transport();
  const clean = await applySchedule(row.hostActorId, intents, { request: ok.request, scheduleChanged: ok.scheduleChanged });
  assert(clean.failures === 0, "a revoke the world confirms reports success");
  assert(ok.calls.filter(c => c.action === "unschedule").length === 2, "one removal per recipient");

  // The regression: the list did not actually clear.
  const stuck = transport({ readBack: () => ["a1", "a2"] });
  const bad = await applySchedule(row.hostActorId, intents, { request: stuck.request, scheduleChanged: stuck.scheduleChanged });
  assert(bad.failures === 1, "a revoke whose schedule did NOT clear is a failure, not a success");
  eq(bad.errors[0].kind, "verify", "caught by the read-back, which is the whole reason it is checked");
  eq(bad.errors[0].readBack, 2, "and it says how many recipients are still on it");
}

console.log("\nschedule-writes — an empty diff");
{
  const t = transport();
  const { failures } = await applySchedule("hostA", { setSchedule: [], unschedule: [] },
    { hostTokenId: "tok1", request: t.request, scheduleChanged: t.scheduleChanged });

  assert(failures === 0, "saving with nothing staged is not a failure");
  eq(t.calls, [], "and writes nothing");
  eq(t.applied, [{ hostTokenId: "tok1" }],
    "but still reconciles — Save doubles as 're-apply now' when a session has drifted");
}

{
  const t = transport();
  await applySchedule("hostA", {}, { request: t.request, scheduleChanged: t.scheduleChanged });
  eq(t.applied, [{}], "with no host token known, the reconcile payload is empty rather than undefined");
}

console.log("\nschedule-writes — a bundle batch");
{
  // Assigning a bundle is just N schedules written at once — the bundle itself never reaches the
  // wire. One member failing must not cost the others their confirmation, because the picker marks
  // exactly the confirmed ones as saved and leaves the rest staged.
  const t = transport({ readBack: (d) => d.buffId === "b3" ? [] : (d.eligibleIds ?? []) });
  const { failures, saved, errors } = await applySchedule("hostA", {
    setSchedule: ["b1", "b2", "b3", "b4"].map(id => ({
      buffId: id, buffName: `Pre-Combat member ${id}`, eligibleIds: ["a1", "a2"],
    })),
    unschedule: [],
  }, { hostTokenId: "tok1", request: t.request, scheduleChanged: t.scheduleChanged });

  assert(failures === 1, "one member of the bundle failed");
  eq(saved.map(s => s.buffId), ["b1", "b2", "b4"], "the other three are confirmed and can be marked saved");
  eq(errors[0].buffName, "Pre-Combat member b3", "the failure names the member, not the bundle");
  assert(t.calls.length === 4, "every member is attempted — a failure does not abandon the batch");
  eq(t.applied, [{ hostTokenId: "tok1" }], "and the whole batch reconciles once, not once per member");
}

console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
