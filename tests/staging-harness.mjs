// Unit tests for scripts/schedule-staging.js — the arithmetic that decides which documents a
// picker save actually writes.
//
// This logic used to live inside openPicker()'s 600-line closure, where nothing could reach it:
// no harness can import picker.js, because mock-foundry.mjs has no Dialog, no document and no
// ResizeObserver. So the rule that matters most — write only the buffs whose schedule changed —
// was verified by opening the dialog by hand and hoping.
//
// Like unit-harness.mjs, this installs NO Foundry globals at all. That is the proof the seam is
// in the right place.
//
// Run:  node tests/staging-harness.mjs
import { Item } from "./mock-foundry.mjs";
import { arraysEqualAsSet, createStaging } from "../scripts/schedule-staging.js";

const SCOPE = "world";

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}
const ids = (arr) => [...arr].sort().join(",");

/** A host buff, optionally with a persisted schedule. */
const buff = (name, eligible = null) => new Item({
  name, type: "buff", system: {},
  flags: eligible ? { [SCOPE]: { eligibleActors: eligible } } : {},
});

// =====================================================================
console.log("\nSeeding from the persisted schedule");
{
  const scheduled = buff("(A) Bless", ["a1", "a2"]);
  const bare = buff("(A) Private");
  const s = createStaging([scheduled, bare]);

  assert(ids(s.stagedIds(scheduled.id)) === "a1,a2", `a scheduled buff starts staged as saved (got ${s.stagedIds(scheduled.id)})`);
  assert(s.stagedIds(bare.id).length === 0, "an unscheduled buff starts empty");
  assert(s.isStaged(scheduled.id, "a1") === true, "isStaged sees a saved recipient");
  assert(s.isStaged(scheduled.id, "zz") === false, "isStaged rejects a stranger");
  assert(s.isStaged("no-such-buff", "a1") === false, "isStaged on an unknown buff is false, not a throw");
  // The staged set must be a COPY. If callers could mutate the internal set, every guarantee
  // below about diff() would be reachable around.
  s.stagedIds(scheduled.id).push("intruder");
  assert(ids(s.stagedIds(scheduled.id)) === "a1,a2", "stagedIds hands out a copy, not the internal set");
}

console.log("\nselectedBuffState — the tri-state checkbox");
{
  const b = buff("(A) Bless", ["a1", "a2"]);
  const s = createStaging([b]);

  let st = s.selectedBuffState(b.id, ["a1", "a2"]);
  assert(st.some && st.all, "everyone selected is staged -> some+all");
  st = s.selectedBuffState(b.id, ["a1", "a3"]);
  assert(st.some && !st.all, "one of two staged -> partial");
  st = s.selectedBuffState(b.id, ["a3", "a4"]);
  assert(!st.some && !st.all, "nobody selected is staged -> neither");
  // Without the length guard, `every()` on an empty array is vacuously true and a row with no
  // selection would render as checked.
  st = s.selectedBuffState(b.id, []);
  assert(!st.some && !st.all, "an empty selection is never 'all'");
}

console.log("\ntoggleForSelection — bulk on/off");
{
  const b = buff("(A) Bless", ["a1"]);
  const s = createStaging([b]);

  // a1 staged, a2 not: partial. A partial selection turns everyone ON — that is what makes an
  // indeterminate checkbox resolve to "on" when clicked, and it is easy to get backwards.
  s.toggleForSelection(b.id, ["a1", "a2"]);
  assert(ids(s.stagedIds(b.id)) === "a1,a2", `a partial selection toggles everyone ON (got ${s.stagedIds(b.id)})`);

  // Now all staged, so the same click flips everyone off.
  s.toggleForSelection(b.id, ["a1", "a2"]);
  assert(s.stagedIds(b.id).length === 0, `an all-staged selection toggles everyone OFF (got ${s.stagedIds(b.id)})`);

  s.toggleForSelection(b.id, ["a3"]);
  assert(ids(s.stagedIds(b.id)) === "a3", "toggling a fresh actor adds it");
  s.toggleForSelection("no-such-buff", ["a1"]);
  assert(ids(s.stagedIds(b.id)) === "a3", "toggling an unknown buff changes nothing and does not throw");
}

console.log("\nremoveActorEverywhere and stagedUnion");
{
  const x = buff("(A) One", ["a1", "a2"]);
  const y = buff("(B) Two", ["a2"]);
  const s = createStaging([x, y]);

  assert(ids(s.stagedUnion()) === "a1,a2", `union dedups an actor staged on two buffs (got ${s.stagedUnion()})`);

  s.removeActorEverywhere("a2");
  assert(ids(s.stagedIds(x.id)) === "a1", "removed from the buff it shared");
  assert(s.stagedIds(y.id).length === 0, "and from the buff where it was alone");
  s.removeActorEverywhere("never-staged");
  assert(ids(s.stagedIds(x.id)) === "a1", "removing an actor that was never staged is a no-op");
}

console.log("\ndiff — write only what changed");
{
  const untouched = buff("(A) Untouched", ["a1"]);
  const added = buff("(A) Added", ["a1"]);
  const removed = buff("(A) Removed", ["a1", "a2"]);
  const s = createStaging([untouched, added, removed]);

  s.toggleForSelection(added.id, ["a2"]);          // a1,a2
  s.removeActorEverywhere("a2");                   // added -> a1 ; removed -> a1

  const d = s.diff();
  // `added` went a1 -> a1,a2 -> a1, i.e. back to where it started, so it must not appear at all.
  const names = d.setSchedule.map(i => i.buffName).sort();
  assert(!names.includes("(A) Untouched"), "a buff nobody touched produces no setSchedule");
  assert(!names.includes("(A) Added"), `a buff edited back to its saved state produces no setSchedule (got ${names})`);
  assert(names.includes("(A) Removed"), "a genuinely changed buff does produce one");
  assert(d.setSchedule.length === 1, `exactly one intent for one changed buff (got ${d.setSchedule.length})`);

  const one = d.setSchedule[0];
  assert(ids(one.eligibleIds) === "a1", `it carries the new, smaller list (got ${one.eligibleIds})`);
  assert(one.buffId === removed.id, "and the buff id the broker needs");

  assert(d.unschedule.length === 1, `one unschedule for the one dropped recipient (got ${d.unschedule.length})`);
  assert(d.unschedule[0].actorId === "a2", "naming the actor that lost the buff");
  // unschedule matches granted copies by NAME across every token of the recipient, so the name
  // has to be on the intent — ids alone cannot build it.
  assert(d.unschedule[0].buffName === "(A) Removed", `and the buff name it keys on (got ${d.unschedule[0].buffName})`);
}

console.log("\ndiff — adding a recipient never unschedules");
{
  const b = buff("(A) Bless", ["a1"]);
  const s = createStaging([b]);
  s.toggleForSelection(b.id, ["a2"]);

  const d = s.diff();
  assert(ids(d.setSchedule[0].eligibleIds) === "a1,a2", "the new recipient is in the schedule");
  assert(d.unschedule.length === 0, `and nothing is unscheduled (got ${d.unschedule.length})`);
}

console.log("\ndiff — the regression this extraction exists for");
{
  // The bug: removals used to be pushed onto an append-only list at click time and never
  // reconciled. Toggle a buff OFF and back ON before saving and the pair stayed queued, so the
  // save asked for setSchedule INCLUDING that actor and then immediately unscheduled the copy it
  // had just asked for — a redundant delete/re-grant that could land inside the engine's flip
  // debounce. Deriving `original \ staged` fresh makes a net-zero edit invisible.
  const b = buff("(A) Bless", ["a1", "a2"]);
  const s = createStaging([b]);

  s.toggleForSelection(b.id, ["a1", "a2"]);   // both staged -> everyone OFF
  assert(s.stagedIds(b.id).length === 0, "sanity: the toggle really did clear it");
  s.toggleForSelection(b.id, ["a1", "a2"]);   // none staged -> everyone back ON
  assert(ids(s.stagedIds(b.id)) === "a1,a2", "sanity: and put it back");

  const d = s.diff();
  assert(d.unschedule.length === 0, `off-then-on queues no unschedule (got ${JSON.stringify(d.unschedule)})`);
  assert(d.setSchedule.length === 0, `and no setSchedule either — nothing changed (got ${d.setSchedule.length})`);

  // Same story via the other mutation path, which used to have its own copy of the append.
  s.removeActorEverywhere("a1");
  s.toggleForSelection(b.id, ["a1"]);
  assert(s.diff().unschedule.length === 0, "remove-then-re-add via Remove Target is equally invisible");
}

console.log("\nmarkSaved advances the on-disk baseline");
{
  const b = buff("(A) Bless", ["a1"]);
  const s = createStaging([b]);
  s.toggleForSelection(b.id, ["a2"]);

  const first = s.diff();
  assert(first.setSchedule.length === 1, "the edit is pending before saving");

  s.markSaved(b.id, first.setSchedule[0].eligibleIds);
  const second = s.diff();
  // Without this, hitting Save twice with the dialog open would re-send everything the first
  // save already persisted.
  assert(second.setSchedule.length === 0, `a second save with no further edits sends nothing (got ${second.setSchedule.length})`);
  assert(second.unschedule.length === 0, "and unschedules nothing");

  s.removeActorEverywhere("a1");
  const third = s.diff();
  assert(third.unschedule.length === 1 && third.unschedule[0].actorId === "a1",
    "a removal AFTER the save is measured against the new baseline, not the original one");
}

console.log("\nsetForSelection — a direction the caller chooses");
{
  const a = buff("(A) One", ["a1"]);
  const b = buff("(A) Two");
  const s = createStaging([a, b]);

  s.setForSelection(a.id, ["a1", "a2"], true);
  assert(ids(s.stagedIds(a.id)) === "a1,a2", "on adds the whole selection, whatever was already there");
  s.setForSelection(a.id, ["a1", "a2"], true);
  assert(ids(s.stagedIds(a.id)) === "a1,a2", "and is idempotent — it sets, it does not flip");
  s.setForSelection(a.id, ["a1"], false);
  assert(ids(s.stagedIds(a.id)) === "a2", "off removes only the selection");
  s.setForSelection("no-such-buff", ["a1"], true);
  assert(s.stagedIds("no-such-buff").length === 0, "an unknown buff is ignored, not a throw");
}

console.log("\nselectedBundleState — one row over several buffs");
{
  const a = buff("(A) One", ["a1"]);
  const b = buff("(A) Two", ["a1", "a2"]);
  const c = buff("(A) Three");
  const s = createStaging([a, b, c]);
  const members = [a.id, b.id, c.id];

  let st = s.selectedBundleState(members, ["a1"]);
  assert(st.some === true && st.all === false, "partial when only some members carry the selection");
  st = s.selectedBundleState([a.id, b.id], ["a1"]);
  assert(st.all === true, "all when every member carries the whole selection");
  st = s.selectedBundleState(members, ["zz"]);
  assert(st.some === false && st.all === false, "nobody staged is neither some nor all");
  st = s.selectedBundleState([], ["a1"]);
  assert(st.all === false, "an empty bundle is never 'all' — otherwise it would render checked");
  st = s.selectedBundleState(members, []);
  assert(st.all === false, "an empty selection is never 'all', matching selectedBuffState");
}

console.log("\na bundle moves as a unit");
{
  // The reason setForSelection exists. These three start in DIFFERENT states, which is exactly
  // what happens once a buff has been scheduled on its own or a member added later.
  const a = buff("(A) One", ["a1"]);
  const b = buff("(A) Two");
  const c = buff("(A) Three", ["a1", "a9"]);
  const s = createStaging([a, b, c]);
  const members = [a.id, b.id, c.id];
  const selection = ["a1"];

  // What the picker's bundle checkbox does: decide once, then force.
  const applyBundle = () => {
    const { all } = s.selectedBundleState(members, selection);
    for (const id of members) s.setForSelection(id, selection, !all);
  };

  applyBundle();
  assert(members.every(id => s.isStaged(id, "a1")),
    "one click converges every member ON, including the one that was already there");
  assert(s.isStaged(c.id, "a9"), "and leaves recipients outside the selection alone");

  applyBundle();
  assert(members.every(id => !s.isStaged(id, "a1")), "a second click takes the whole bundle back OFF together");
  assert(s.isStaged(c.id, "a9"), "still without touching anyone outside the selection");

  // Back ON, which returns a and c to exactly what is on disk. Only b — the member that was
  // never scheduled — actually differs, so a whole off/on cycle writes ONE document, not three.
  applyBundle();
  const d = s.diff();
  assert(d.setSchedule.length === 1 && d.setSchedule[0].buffId === b.id,
    `a bundle round-trip writes only the member that genuinely differs from disk (got ${d.setSchedule.length})`);
  assert(d.unschedule.length === 0, "and takes nobody's granted copy back");
}

console.log("\narraysEqualAsSet");
{
  assert(arraysEqualAsSet(["a", "b"], ["b", "a"]), "order does not matter");
  assert(!arraysEqualAsSet(["a"], ["a", "b"]), "a size mismatch is not equal");
  assert(arraysEqualAsSet(["a", "a"], ["a"]), "duplicates collapse — these are sets of ids");
  assert(arraysEqualAsSet([], []), "two empty lists are equal");
  assert(!arraysEqualAsSet(["a"], ["b"]), "same size, different members");
}

console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
