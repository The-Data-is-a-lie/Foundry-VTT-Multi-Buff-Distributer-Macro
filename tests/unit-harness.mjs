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
import { counterData, grantData, resolveFormulas, unresolvedChanges } from "../scripts/derive.js";

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}
const eq = (a, b, msg) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)})`);

// A buff document double. `flags` is written in the same shape Foundry stores it.
const doc = (data) => new Item({ type: "buff", ...data });
const withFlags = (flags) => doc({ name: "X", system: {}, flags: { [FLAG_SCOPE]: flags } });

// Substitution + evaluation is Foundry's job (scripts/roll-eval.js wraps Roll.replaceFormulaData
// and Roll.safeEval, and tests/formula-harness.mjs exercises that against the real contract). This
// stand-in is deliberately arithmetic-only, so everything below tests derive.js's OWN logic — which
// fields it touches, all-or-nothing substitution, negation, the flags replacement — with no globals
// installed at all. That this file needs none is the point of the seam.
const substitute = (formula, rollData) => String(formula).replace(/@([\w.]+)/g, (match, path) => {
  let cur = rollData;
  for (const k of path.split(".")) { if (cur == null) return match; cur = cur[k]; }
  return cur == null ? match : String(cur);
});
const evaluator = (formula, rollData) => {
  const text = substitute(formula, rollData);
  if (text.includes("@") || !/^[0-9+\-*/().\s]+$/.test(text.trim())) return { ok: false, text };
  try {
    const value = Function(`"use strict"; return (${text});`)();
    return typeof value === "number" && isFinite(value) ? { ok: true, value, text } : { ok: false, text };
  } catch (e) { return { ok: false, text }; }
};
const opts = { evaluator, substitute };

// =====================================================================
console.log("\naura-buff — Aura Range parsing");
{
  eq(getAuraRange(doc({ system: { description: { value: "Aura Range: 30" } } })), 30, "bare line");
  eq(getAuraRange(doc({ system: { description: { value: "<p>Bless.</p><p>Aura Range: 60</p>" } } })), 60, "read through HTML tags");
  eq(getAuraRange(doc({ system: { description: { value: "aura range : 15" } } })), 15, "case- and space-insensitive");
  eq(getAuraRange(doc({ system: { description: { value: "Aura Range: 0" } } })), 0, "0 parses as 0, not as absent");
  eq(getAuraRange(doc({ system: { description: { value: "no control line here" } } })), null, "absent reads null");
  eq(getAuraRange(doc({ system: {} })), null, "missing description reads null");

  // THE REGRESSION. Tags used to be deleted rather than replaced with a space, so two paragraphs
  // fused into one string and `\d+` read straight across the break: this buff reported a 105 ft
  // aura. It fails in the direction that hides itself — the aura only gets BIGGER, so the buff
  // still reaches everyone it should, and nothing warns.
  eq(getAuraRange(doc({ system: { description: { value: "<p>Aura Range: 10</p><p>5 rounds.</p>" } } })), 10,
    "a following block starting with a digit does not extend the range");
  eq(getAuraRange(doc({ system: { description: { value: "<p>Aura Range: 10;</p><p>5 rounds.</p>" } } })), 10,
    "and the trailing ; that used to mask it still works");
  eq(getAuraRange(doc({ system: { description: { value: "<p>Aura Range: 10; onlyothers</p>" } } })), 10,
    "both directives on one line, semicolon-separated");
  eq(getAuraRange(doc({ system: { description: { value: "<p>Aura Range: 1</p><p>0 rounds.</p>" } } })), 1,
    "the digits either side of a break stay separate numbers");
}

console.log("\naura-buff — onlyothers marker");
{
  assert(hasOnlyOthers(doc({ name: "Bless onlyothers", system: {} })), "found in the name");
  assert(hasOnlyOthers(doc({ name: "Bless", system: { description: { value: "<p>ONLYOTHERS</p>" } } })), "found in the description, any case");
  assert(!hasOnlyOthers(doc({ name: "Bless", system: { description: { value: "helps only others nearby" } } })),
    "the words 'only others' spaced apart are NOT the marker");
  assert(!hasOnlyOthers(doc({ name: "Bless", system: {} })), "absent is absent");
  assert(!hasOnlyOthers(doc({ name: "Bless", system: { description: { value: "<p>only</p><p>others</p>" } } })),
    "two blocks do not fuse into the marker");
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
  // The semicolon tables actually write. The strip used to stop at the digits, so a lone `<p>;</p>`
  // rode along onto every copy handed out — as seen on a real granted copy in the live world.
  eq(stripControlSyntax("<p>Aura Range: 30;</p><p>Kept.</p>"), "<p>Kept.</p>",
    "a trailing ; leaves no orphan block");
  eq(stripControlSyntax("<p>Aura Range: 10; onlyothers</p><p>Kept.</p>"), "<p>Kept.</p>",
    "both directives on one line, separated by ;");
  eq(stripControlSyntax("<p>onlyothers;</p><p>Kept.</p>"), "<p>Kept.</p>", "and on the marker alone");
  eq(stripControlSyntax("<p>Bless; a prayer.</p>"), "<p>Bless; a prayer.</p>",
    "a semicolon in ordinary prose is left alone");

  eq(stripControlSyntax(""), "", "empty string passes through");
  eq(stripControlSyntax(undefined), undefined, "non-string passes through untouched");
}

// =====================================================================
console.log("\nderive — resolving @-formulas against the host");
{
  const host = { system: { abilities: { str: { mod: 4 } } } };
  const item = doc({ name: "B", system: { changes: [{ formula: "@abilities.str.mod" }] } });
  eq(resolveFormulas(item, host, opts).system.changes[0].formula, "4", "an @path becomes the host's number");

  const arith = doc({ name: "B", system: { changes: [{ formula: "@abilities.str.mod * 2 + 1" }] } });
  eq(resolveFormulas(arith, host, opts).system.changes[0].formula, "9", "arithmetic around the path is evaluated");

  const missing = doc({ name: "B", system: { changes: [{ formula: "@abilities.cha.mod" }] } });
  eq(resolveFormulas(missing, host, opts).system.changes[0].formula, "@abilities.cha.mod",
    "an unresolvable path is left verbatim, never silently zeroed");

  // A formula that cannot collapse to a number is still SUBSTITUTED. PF1 evaluates the text on
  // the recipient's sheet either way, so the only thing that matters is that the host is no
  // longer in it — `4 d6` uses the host's Strength, `@abilities.str.mod d6` would use the
  // recipient's. This used to keep the original, which is precisely the silent-wrong-number bug.
  const dicey = doc({ name: "B", system: { changes: [{ formula: "@abilities.str.mod d6" }] } });
  eq(resolveFormulas(dicey, host, opts).system.changes[0].formula, "4 d6",
    "a formula that will not collapse still loses its host");

  const plain = doc({ name: "B", system: { changes: [{ formula: "5" }] } });
  eq(resolveFormulas(plain, host, opts).system.changes[0].formula, "5", "a formula with no @ is untouched");

  const notBuff = new Item({ name: "F", type: "feat", system: { changes: [{ formula: "@abilities.str.mod" }] } });
  eq(resolveFormulas(notBuff, host, opts).system.changes[0].formula, "@abilities.str.mod", "non-buff items are copied as-is");

  // The source document must never be mutated — a granted copy that edited the host would be a
  // silent data-loss bug on the host's own sheet.
  eq(item.system.changes[0].formula, "@abilities.str.mod", "the host buff itself is left alone");

  // `value` is the other field a PF1 change carries a number in, and counterData has always
  // negated both — but resolution only ever looked at `formula`, so an @path sitting in `value`
  // was handed to the recipient intact and computed against THEM.
  const valued = doc({ name: "B", system: { changes: [{ value: "@abilities.str.mod + 1" }] } });
  eq(resolveFormulas(valued, host, opts).system.changes[0].value, "5", "an @path in `value` resolves too");

  const both = doc({ name: "B", system: { changes: [{ value: "@abilities.str.mod", formula: "@abilities.cha.mod" }] } });
  const bothOut = resolveFormulas(both, host, opts).system.changes[0];
  eq(bothOut.value, "4", "both fields are considered independently");
  eq(bothOut.formula, "@abilities.cha.mod", "and one failing does not affect the other");

  const numeric = doc({ name: "B", system: { changes: [{ value: 7 }] } });
  eq(resolveFormulas(numeric, host, opts).system.changes[0].value, 7, "a plain number is left as a number, not stringified");
}

console.log("\nderive — which changes will compute against the recipient");
{
  const rollData = { abilities: { str: { mod: 4 } } };
  const clean = doc({ name: "B", system: { changes: [{ formula: "@abilities.str.mod" }, { formula: "3" }] } });
  eq(unresolvedChanges(clean, rollData, opts), [], "everything that resolves reports nothing");

  const broken = doc({ name: "B", system: { changes: [{ formula: "@abilities.cha.mod * 2" }] } });
  const found = unresolvedChanges(broken, rollData, opts);
  eq(found.length, 1, "an @path with nowhere to resolve is reported");
  eq(found[0].field, "formula", "naming the field it sits in");
  eq(found[0].formula, "@abilities.cha.mod * 2", "and the formula as written");

  // A die resolves to itself on any sheet, so it is not a wrong number — only a surviving @ is.
  const dice = doc({ name: "B", system: { changes: [{ formula: "2d6" }] } });
  eq(unresolvedChanges(dice, rollData, opts), [], "a plain dice term is not a problem");

  const mixed = doc({ name: "B", system: { changes: [{ value: "@nope", formula: "@abilities.str.mod" }] } });
  eq(unresolvedChanges(mixed, rollData, opts).map(u => u.field), ["value"], "`value` is checked as well as `formula`");

  eq(unresolvedChanges(doc({ name: "B", system: {} }), rollData, opts), [], "a buff with no changes reports nothing");
  eq(unresolvedChanges(undefined, rollData, opts), [], "a missing item reports nothing rather than throwing");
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

  const full = grantData(src, hostActor, hostToken, 30, { lean: false, evaluator });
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

  const lean = grantData(src, hostActor, hostToken, 30, { lean: true, evaluator });
  eq(lean.system.description.value, "<p><em>Granted by Chad's Token.</em></p>", "lean mode names the source token");

  // Lean mode replaces the description with a fixed-length line, so what it saves depends
  // entirely on how long the original was — on a two-word description it is actually LARGER.
  // The saving is real at the sizes that matter: the mean real buff description is ~491 B.
  const wordy = doc({
    name: "Bless (CHAD)",
    system: { active: false, description: { value: "<p>" + "Morale bonus. ".repeat(40) + "</p>" }, changes: [] },
    flags: {},
  });
  const wordyFull = grantData(wordy, hostActor, hostToken, 30, { lean: false, evaluator });
  const wordyLean = grantData(wordy, hostActor, hostToken, 30, { lean: true, evaluator });
  assert(wordyLean.system.description.value.length < wordyFull.system.description.value.length / 2,
    `lean at least halves a realistic description (${wordyFull.system.description.value.length} B -> ${wordyLean.system.description.value.length} B)`);

  const noTokenName = grantData(src, hostActor, { id: "tok1", name: "" }, 30, { lean: true, evaluator });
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

  const c = counterData(src, hostActor, "Bless onlyothers (Host Counter)", opts);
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
