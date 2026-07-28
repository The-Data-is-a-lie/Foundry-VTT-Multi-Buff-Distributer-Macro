// Unit tests for the two pure modules: scripts/aura-buff.js and scripts/derive.js.
//
// Neither reads `game`, `canvas` or a setting, so this harness installs no globals at all —
// which is the point of having extracted them. Everything below is a plain function call.
//
// Run:  node tests/unit-harness.mjs
import { Item } from "./mock-foundry.mjs";
import {
  FLAG_SCOPE, counterOfId, eligibleOf, getAuraRange, hasOnlyOthers, hostBuffsOf,
  isBuffActive, isScheduled, linkOf, stripControlSyntax,
} from "../scripts/aura-buff.js";
import { counterData, grantData, resolveFormulas } from "../scripts/derive.js";

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}
const eq = (a, b, msg) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)})`);

// A buff document double. `flags` is written in the same shape Foundry stores it.
const doc = (data) => new Item({ type: "buff", ...data });
const withFlags = (flags) => doc({ name: "X", system: {}, flags: { [FLAG_SCOPE]: flags } });

// =====================================================================
console.log("\naura-buff — Aura Range parsing");
{
  eq(getAuraRange(doc({ system: { description: { value: "Aura Range: 30" } } })), 30, "bare line");
  eq(getAuraRange(doc({ system: { description: { value: "<p>Bless.</p><p>Aura Range: 60</p>" } } })), 60, "read through HTML tags");
  eq(getAuraRange(doc({ system: { description: { value: "aura range : 15" } } })), 15, "case- and space-insensitive");
  eq(getAuraRange(doc({ system: { description: { value: "Aura Range: 0" } } })), 0, "0 parses as 0, not as absent");
  eq(getAuraRange(doc({ system: { description: { value: "no control line here" } } })), null, "absent reads null");
  eq(getAuraRange(doc({ system: {} })), null, "missing description reads null");
}

console.log("\naura-buff — onlyothers marker");
{
  assert(hasOnlyOthers(doc({ name: "Bless onlyothers", system: {} })), "found in the name");
  assert(hasOnlyOthers(doc({ name: "Bless", system: { description: { value: "<p>ONLYOTHERS</p>" } } })), "found in the description, any case");
  assert(!hasOnlyOthers(doc({ name: "Bless", system: { description: { value: "helps only others nearby" } } })),
    "the words 'only others' spaced apart are NOT the marker");
  assert(!hasOnlyOthers(doc({ name: "Bless", system: {} })), "absent is absent");
}

console.log("\naura-buff — active state and flag accessors");
{
  assert(isBuffActive(doc({ system: { active: true } })) === true, "active buff reads true");
  assert(isBuffActive(doc({ system: { active: false } })) === false, "inactive buff reads false");
  assert(isBuffActive(doc({ system: {} })) === false, "missing active defaults to false");

  eq(eligibleOf(withFlags({ eligibleActors: ["a", "b"] })), ["a", "b"], "eligibleOf returns the schedule");
  eq(eligibleOf(doc({ name: "X", system: {} })), [], "eligibleOf is [] when unset, never undefined");
  eq(eligibleOf(withFlags({ eligibleActors: "not an array" })), [], "eligibleOf rejects a non-array");

  assert(isScheduled(withFlags({ eligibleActors: ["a"] })) === true, "a scheduled buff is a host");
  assert(isScheduled(withFlags({ eligibleActors: [] })) === false, "an emptied schedule is not a host");
  assert(isScheduled(doc({ name: "X", system: {} })) === false, "an unscheduled buff is not a host");

  eq(linkOf(withFlags({ link: { sourceActorId: "h" } })), { sourceActorId: "h" }, "linkOf reads the grant marker");
  eq(linkOf(doc({ name: "X", system: {} })), null, "linkOf is null on an actor's own buff");
  eq(counterOfId(withFlags({ counterOf: "buff1" })), "buff1", "counterOfId reads the host buff id");
  eq(counterOfId(doc({ name: "X", system: {} })), null, "counterOfId is null on anything else");
}

console.log("\naura-buff — what can be distributed from an actor");
{
  // One definition, shared by the picker's list and the live-schedules panel. Both used to check
  // this separately: miss an exclusion in the picker and a schedule becomes unrevokable, miss it
  // in the panel and the backstop under-reports.
  const own = doc({ _id: "b1", name: "(CHAD) Buff #3", system: {} });
  const scheduled = doc({ _id: "b2", name: "(STATS) Test Buff", system: {}, flags: { [FLAG_SCOPE]: { eligibleActors: ["a1"] } } });
  const counter = doc({ _id: "b3", name: "Bless (Host Counter)", system: {}, flags: { [FLAG_SCOPE]: { counterOf: "b1" } } });
  const received = doc({ _id: "b4", name: "Bless", system: {}, flags: { [FLAG_SCOPE]: { link: { sourceActorId: "hostB" } } } });
  const feat = new Item({ _id: "f1", name: "Power Attack", type: "feat", system: {} });
  const actor = { items: [own, scheduled, counter, received, feat] };

  eq(hostBuffsOf(actor).map(i => i.id ?? i._id), ["b1", "b2"],
    "keeps the actor's own buffs, scheduled or not");
  assert(!hostBuffsOf(actor).includes(counter),
    "excludes an engine-generated Host Counter — distributing one would cancel the buff for everybody");
  assert(!hostBuffsOf(actor).includes(received),
    "excludes a copy this actor RECEIVED — it is somebody else's schedule, not theirs to share");
  assert(!hostBuffsOf(actor).includes(feat), "excludes anything that is not a buff");
  eq(hostBuffsOf({ items: [] }), [], "an actor with no items yields nothing");
  eq(hostBuffsOf(undefined), [], "a missing actor yields nothing rather than throwing");
}

console.log("\naura-buff — stripping control syntax");
{
  eq(stripControlSyntax("<p>Bless.</p><p>Aura Range: 30</p>"), "<p>Bless.</p>", "removes the range line and the block it emptied");
  eq(stripControlSyntax("<p>onlyothers</p><p>Real text.</p>"), "<p>Real text.</p>", "removes the marker and its block");
  eq(stripControlSyntax("<p>&nbsp;</p><p>Kept.</p>"), "<p>Kept.</p>", "collapses an already-empty &nbsp; block");
  eq(stripControlSyntax("<p>A <br/> B</p>"), "<p>A <br/> B</p>", "a block with real content survives its <br/>");
  eq(stripControlSyntax(""), "", "empty string passes through");
  eq(stripControlSyntax(undefined), undefined, "non-string passes through untouched");
}

// =====================================================================
console.log("\nderive — resolving @-formulas against the host");
{
  const host = { system: { abilities: { str: { mod: 4 } } } };
  const item = doc({ name: "B", system: { changes: [{ formula: "@abilities.str.mod" }] } });
  eq(resolveFormulas(item, host).system.changes[0].formula, "4", "an @path becomes the host's number");

  const arith = doc({ name: "B", system: { changes: [{ formula: "@abilities.str.mod * 2 + 1" }] } });
  eq(resolveFormulas(arith, host).system.changes[0].formula, "9", "arithmetic around the path is evaluated");

  const missing = doc({ name: "B", system: { changes: [{ formula: "@abilities.cha.mod" }] } });
  eq(resolveFormulas(missing, host).system.changes[0].formula, "@abilities.cha.mod",
    "an unresolvable path is left verbatim, never silently zeroed");

  // Substitution and evaluation are all-or-nothing: if the substituted text is not pure
  // arithmetic there is nothing safe to evaluate, so the ORIGINAL formula is kept and PF1's own
  // roll parser gets to see the @path. Handing over a half-substituted "4 d6" would strip the
  // formula of the reference PF1 needs without producing a number.
  const unsafe = doc({ name: "B", system: { changes: [{ formula: "@abilities.str.mod d6" }] } });
  eq(resolveFormulas(unsafe, host).system.changes[0].formula, "@abilities.str.mod d6",
    "a dice expression is left entirely alone, not half-substituted");

  const plain = doc({ name: "B", system: { changes: [{ formula: "5" }] } });
  eq(resolveFormulas(plain, host).system.changes[0].formula, "5", "a formula with no @ is untouched");

  const notBuff = new Item({ name: "F", type: "feat", system: { changes: [{ formula: "@abilities.str.mod" }] } });
  eq(resolveFormulas(notBuff, host).system.changes[0].formula, "@abilities.str.mod", "non-buff items are copied as-is");

  // The source document must never be mutated — a granted copy that edited the host would be a
  // silent data-loss bug on the host's own sheet.
  eq(item.system.changes[0].formula, "@abilities.str.mod", "the host buff itself is left alone");
}

console.log("\nderive — the granted copy");
{
  const hostActor = { id: "hostA", name: "Chad", system: { abilities: { str: { mod: 4 } } } };
  const hostToken = { id: "tok1", name: "Chad's Token" };
  const src = doc({
    _id: "buff1", name: "Bless (CHAD)", sort: 100,
    system: { active: false, description: { value: "<p>Morale bonus.</p><p>Aura Range: 30</p>" }, changes: [] },
    flags: { [FLAG_SCOPE]: { eligibleActors: ["a1", "a2"] } },
  });

  const full = grantData(src, hostActor, hostToken, 30, { lean: false });
  assert(full._id === undefined, "the source id is dropped so Foundry mints a new one");
  assert(full.system.active === true, "the copy arrives switched on");
  assert(/Morale bonus/.test(full.system.description.value), "full mode keeps the real description");
  assert(!/Aura Range/.test(full.system.description.value), "full mode strips the control line");
  eq(full.flags[FLAG_SCOPE].link, { sourceTokenId: "tok1", sourceActorId: "hostA", range: 30 },
    "the copy records where it came from");
  // This is the assertion that matters most: flags are REPLACED, not merged. If the host's
  // eligibleActors survived onto the copy, the reconciler would read the copy as a host buff and
  // start redistributing it — the buff would propagate outward forever.
  assert(full.flags[FLAG_SCOPE].eligibleActors === undefined,
    "the host's schedule does NOT survive onto the copy");

  const lean = grantData(src, hostActor, hostToken, 30, { lean: true });
  eq(lean.system.description.value, "<p><em>Granted by Chad's Token.</em></p>", "lean mode names the source token");

  // Lean mode replaces the description with a fixed-length line, so what it saves depends
  // entirely on how long the original was — on a two-word description it is actually LARGER.
  // The saving is real at the sizes that matter: the mean real buff description is ~491 B.
  const wordy = doc({
    name: "Bless (CHAD)",
    system: { active: false, description: { value: "<p>" + "Morale bonus. ".repeat(40) + "</p>" }, changes: [] },
    flags: {},
  });
  const wordyFull = grantData(wordy, hostActor, hostToken, 30, { lean: false });
  const wordyLean = grantData(wordy, hostActor, hostToken, 30, { lean: true });
  assert(wordyLean.system.description.value.length < wordyFull.system.description.value.length / 2,
    `lean at least halves a realistic description (${wordyFull.system.description.value.length} B -> ${wordyLean.system.description.value.length} B)`);

  const noTokenName = grantData(src, hostActor, { id: "tok1", name: "" }, 30, { lean: true });
  assert(/Granted by Chad\./.test(noTokenName.system.description.value), "a nameless token falls back to the actor name");
}

console.log("\nderive — the host counter");
{
  const hostActor = { id: "hostA", name: "Chad", system: { abilities: { str: { mod: 4 } } } };
  const src = doc({
    _id: "buff1", name: "Bless onlyothers", sort: 42,
    system: {
      active: true,
      description: { value: "<p>Morale.</p><p>onlyothers</p>" },
      changes: [
        { value: 2, formula: "3" },
        { formula: "@abilities.str.mod" },
        { value: "1d4" },
        { value: "-(7)" },
      ],
    },
    flags: { [FLAG_SCOPE]: { eligibleActors: ["a1"] } },
  });

  const c = counterData(src, hostActor, "Bless onlyothers (Host Counter)");
  eq(c.name, "Bless onlyothers (Host Counter)", "the counter is renamed");
  eq(c.sort, 42, "it sorts next to the buff it negates");
  assert(c.system.active === true, "it is created switched on");
  eq(c.system.changes[0].value, "-(2)", "a numeric value is wrapped, not just sign-flipped");
  eq(c.system.changes[0].formula, "-(3)", "a numeric formula is wrapped");
  eq(c.system.changes[1].formula, "-(4)", "an @path is resolved against the host FIRST, then negated");
  eq(c.system.changes[2].value, "-(1d4)", "a dice expression is wrapped whole");
  eq(c.system.changes[3].value, "-(7)", "an already-negated value is not double-wrapped");
  assert(!/onlyothers/.test(c.system.description.value), "control syntax is stripped from the counter too");
  assert(!/Granted by/.test(c.system.description.value), "a counter is never labelled as granted — nothing granted it");
  eq(c.flags[FLAG_SCOPE], { counterOf: "buff1" },
    "flags are replaced with counterOf alone, so the counter can never be mistaken for a host buff");
}

console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
