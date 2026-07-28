// Tests for scripts/roll-eval.js — taking the host out of a formula before the copy is handed over.
//
// This is the one place where a bug produces a PLAUSIBLE wrong answer rather than an obvious one:
// an @path left in a formula is resolved by PF1 against whoever holds the item, so a copy on an
// ally computes from the ALLY's stats and looks entirely correct on the sheet. Every case below is
// really asking "is the host out of this formula, or does it silently follow the recipient?".
//
// The job is SUBSTITUTION, not computation — PF1 evaluates the change on the recipient's sheet
// either way, so `floor(4 / 2)` and `1d6 + 4` are both perfectly good answers. Several cases here
// exist because an earlier version tried to compute instead, and abandoned any formula it could
// not reduce to a bare number.
//
// Run:  node tests/formula-harness.mjs
import { installFoundryMocks, Item } from "./mock-foundry.mjs";

installFoundryMocks();
const { foundryEvaluator, rollDataFor, substitute, suggestPath, survivingPaths } =
  await import("../scripts/roll-eval.js");
const { counterData, describeUnresolved, resolveFormulas, unresolvedChanges } =
  await import("../scripts/derive.js");

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}
const eq = (a, b, msg) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)})`);

// A cleric 7 with Wis 18 (+4), Str 13 (+1) and BAB +5 — the shape PF1 hands to a roll.
const ROLL_DATA = {
  abilities: { wis: { mod: 4 }, str: { mod: 1 } },
  attributes: { bab: { total: 5 }, hd: { total: 7 } },
  classes: { cleric: { level: 7 } },
  traits: { size: { value: "med" } },
  level: 7,
};
const buff = (changes) => new Item({ type: "buff", name: "B", system: { changes } });
const bake = (changes, rollData = ROLL_DATA) => resolveFormulas(buff(changes), null, { rollData }).system.changes;

// =====================================================================
console.log("\nsubstitution — the host's numbers go in");
{
  eq(substitute("@abilities.wis.mod + @attributes.bab.total", ROLL_DATA), "4 + 5",
    "the everyday case: two numeric paths");
  eq(substitute("floor(@classes.cleric.level / 2)", ROLL_DATA), "floor(7 / 2)", "a math function is left intact around the value");
  eq(substitute("@abilities.cha.mod", ROLL_DATA), "@abilities.cha.mod", "an unknown path stays written — that IS the signal");
  eq(substitute("@abilities.wis.mod + @abilities.cha.mod", ROLL_DATA), "4 + @abilities.cha.mod",
    "a partial resolution still shows the surviving @");
  eq(substitute("3 + 4", ROLL_DATA), "3 + 4", "a formula with no @ passes through");
  eq(substitute("@abilities.wis.mod", undefined), "@abilities.wis.mod", "no roll data resolves nothing");
}

console.log("\nbaking — what ends up on the recipient");
{
  eq(bake([{ formula: "@abilities.wis.mod + @attributes.bab.total" }])[0].formula, "9",
    "wis mod + bab total bakes to the host's number");
  eq(bake([{ formula: "floor(@classes.cleric.level / 2)" }])[0].formula, "3",
    "a math function collapses — cosmetic, but nicer to read on the sheet");
  eq(bake([{ value: "@abilities.wis.mod" }])[0].value, "4", "`value` is resolved as well as `formula`");
  eq(bake([{ formula: "2" }])[0].formula, "2", "a formula with no @ is untouched");

  // THE REGRESSION. A die used to make the whole formula unresolvable, so the copy kept
  // "@abilities.wis.mod" and PF1 computed it from the RECIPIENT's Wisdom. Collapsing was never
  // needed — the die rolls on their sheet, the +4 just has to already be the host's.
  eq(bake([{ formula: "1d6 + @abilities.wis.mod" }])[0].formula, "1d6 + 4",
    "a die keeps its dice and loses the host — no longer abandoned wholesale");
  eq(bake([{ formula: "2d8" }])[0].formula, "2d8", "a pure dice term is untouched, having no host in it");

  // Likewise a path whose value is not a number. It cannot collapse, but it can still be
  // substituted, which is all that was ever required.
  eq(bake([{ formula: "@traits.size.value" }])[0].formula, "med",
    "a non-numeric path substitutes rather than being abandoned");
}

console.log("\nbaking — per REFERENCE, not per field");
{
  // THE REGRESSION THIS SECTION EXISTS FOR. Substitution used to be all-or-nothing per field: the
  // text was computed and then thrown away entirely if any one @ had survived it. A single typo'd
  // path therefore dragged every other reference sharing its formula back to the recipient, and
  // PF1 showed a number that was wrong but entirely plausible. Reported as: a buff shared by PASCAL
  // computing from the ALLY's stats, because `@abilties` was missing its `i`.
  eq(bake([{ formula: "@abilties.wis.mod + @attributes.hd.total + @level" }])[0].formula,
    "@abilties.wis.mod + 7 + 7",
    "one unresolvable path no longer drags the resolvable ones back to the recipient");

  eq(bake([{ value: "@abilties.wis.mod + @level" }])[0].value, "@abilties.wis.mod + 7",
    "`value` is baked per reference too — counterData negates both fields, so both are real");

  // The other half of the same rule: what cannot be resolved is never invented. A path the host
  // knows nothing about is worth more handed over intact than silently turned into 0, which would
  // read on the sheet as a legitimately small bonus.
  eq(bake([{ formula: "@abilities.cha.mod * 2" }])[0].formula, "@abilities.cha.mod * 2",
    "a field where NOTHING resolves comes back byte-identical — never a silent 0");
  eq(bake([{ formula: "@nope + @also.nope" }])[0].formula, "@nope + @also.nope",
    "and that holds for several unresolvable paths in one field");

  const src = buff([{ formula: "@abilities.wis.mod" }]);
  resolveFormulas(src, null, { rollData: ROLL_DATA });
  eq(src.system.changes[0].formula, "@abilities.wis.mod", "the host buff itself is never mutated");
}

console.log("\ncounterData — the host's own negating copy bakes the same way");
{
  const counter = counterData(buff([
    { formula: "@abilties.wis.mod + @level" },
    { value: "@abilities.wis.mod" },
  ]), null, "counter", { rollData: ROLL_DATA });

  eq(counter.system.changes[0].formula, "-(@abilties.wis.mod + 7)",
    "a partly-baked formula still gets wrapped as an expression, not sign-flipped");
  eq(counter.system.changes[1].value, "-(4)", "and a fully resolved value negates as it always did");
}

console.log("\nreporting — and it agrees with what was baked");
{
  const item = buff([
    { formula: "1d6 + @abilities.wis.mod" },
    { formula: "@abilities.cha.mod" },
    { value: "@nope" },
    { formula: "floor(@level / 2)" },
  ]);
  const found = unresolvedChanges(item, ROLL_DATA);

  eq(found.map(u => u.formula), ["@abilities.cha.mod", "@nope"],
    "exactly the changes that kept an @ — the dice one baked fine and is not reported");
  eq(found.map(u => u.field), ["formula", "value"], "`value` is checked as well as `formula`");

  // The invariant that broke last time: the report and the write path must not disagree.
  const baked = resolveFormulas(item, null, { rollData: ROLL_DATA }).system.changes;
  const stillHosted = baked.filter(c => String(c.formula ?? c.value).includes("@")).length;
  eq(stillHosted, found.length, "every change that kept an @ after baking is one the report named");

  eq(unresolvedChanges(buff([]), ROLL_DATA), [], "a buff with no changes reports nothing");
  eq(unresolvedChanges(undefined, ROLL_DATA), [], "a missing item reports nothing rather than throwing");

  // Per reference, not per field — a formula can now be half baked and half not, and "1 formula
  // is wrong" would describe that badly.
  const partly = unresolvedChanges(
    buff([{ target: "mhp", formula: "@abilties.wis.mod + @attributes.hd.total" }]), ROLL_DATA);
  eq(partly.length, 1, "one affected field");
  eq(partly[0].paths, ["@abilties.wis.mod"], "and only the reference that actually survived it");
  eq(partly[0].resolved, "@abilties.wis.mod + 7", "the substituted text rides along for context");
  eq(partly[0].target, "mhp", "named by the target a reader has to go and find on the sheet");

  eq(unresolvedChanges(buff([{ formula: "@nope + @nope" }]), ROLL_DATA)[0].paths, ["@nope"],
    "the same bad path twice in one formula is one mistake, not two");
}

console.log("\nsurvivingPaths + suggestPath — naming what broke, and how to spell it");
{
  eq(survivingPaths("1d6 + 4"), [], "a fully substituted formula has nothing left to name");
  eq(survivingPaths("@abilties.wis.mod + 7 + 7"), ["@abilties.wis.mod"], "the leftover is named with its @");
  eq(survivingPaths("@a.b + @c.d"), ["@a.b", "@c.d"], "several, in the order they appear");

  // The actual reported typo. The walk dies on the FIRST missing segment and compares it against
  // the keys that exist at that level — one letter out of `abilities`.
  eq(suggestPath("@abilties.wis.mod", ROLL_DATA), "@abilities.wis.mod", "a near-miss at the top level");
  eq(suggestPath("@abilities.wid.mod", ROLL_DATA), "@abilities.wis.mod",
    "and one nested two levels down, with the rest of the path carried through untouched");

  assert(suggestPath("@nope", ROLL_DATA) === null, "nothing close enough yields no suggestion at all");
  assert(suggestPath("@abilities.wis.mod", ROLL_DATA) === null, "a path that resolves was never the problem");
  assert(suggestPath("@level.deeper", ROLL_DATA) === null, "a path running off the end of a number has no siblings");
  assert(suggestPath("@anything", undefined) === null, "no roll data suggests nothing rather than throwing");
}

console.log("\ndescribeUnresolved — one wording, shared by the picker and the overview");
{
  eq(describeUnresolved([]), "", "nothing unresolved describes as nothing, so a caller can test it directly");
  eq(describeUnresolved(undefined), "", "and a missing list does not throw");

  const text = describeUnresolved(unresolvedChanges(
    buff([{ target: "mhp", formula: "@abilties.wis.mod + @level" }]), ROLL_DATA));
  assert(text.includes("mhp.formula"), "the change is named by target and field");
  assert(text.includes("@abilties.wis.mod"), "the offending path is quoted as written");
  assert(text.includes("did you mean @abilities.wis.mod"), "and the correction is spelled out");
  assert(!text.includes("@level"), "a reference that baked fine is not mentioned");
}

console.log("\nrollDataFor — the ITEM's roll data, which is what PF1 uses for a change");
{
  // PF1 evaluates a change with `this.parent.getRollData()`, and ItemPF.getRollData() returns the
  // actor's roll data with `@item` folded in. Passing only the actor's means @item.* resolves
  // against nothing and quietly follows the recipient.
  const actor = { system: { a: 1 }, getRollData: () => ({ ...ROLL_DATA }) };
  const item = { getRollData: () => ({ ...ROLL_DATA, item: { level: 3 } }) };

  eq(rollDataFor(item, actor).item.level, 3, "the item's roll data wins — it is the only source of @item");
  assert(rollDataFor(null, actor).item === undefined, "the actor's roll data has no @item, by design");
  eq(rollDataFor(null, actor).level, 7, "falling back to the actor still resolves everything else");
  eq(rollDataFor(null, { system: { a: 1 } }).a, 1, "a plain object falls back to system");
  eq(rollDataFor(null, undefined), {}, "no actor at all yields an empty object rather than throwing");

  const thrower = { getRollData: () => { throw new Error("derived data not ready"); } };
  eq(rollDataFor(thrower, actor).level, 7, "an item whose roll data throws falls back to the actor");
  eq(rollDataFor(null, { system: { a: 2 }, getRollData: () => { throw new Error("nope"); } }).a, 2,
    "an actor whose roll data throws falls back to system rather than breaking the pass");

  eq(bake([{ formula: "@item.level + @abilities.wis.mod" }], item.getRollData())[0].formula, "7",
    "@item.* resolves when the item's roll data is used");
  eq(bake([{ formula: "@item.level" }], actor.getRollData())[0].formula, "@item.level",
    "and does not when only the actor's is — the gap this closes");
}

console.log("\nroll class lookup and the sandbox");
{
  // PF1 does CONFIG.Dice.rolls.unshift(RollPF); roll-eval.js finds it by looking for safeRollSync
  // rather than by name or index, so another module unshifting its own Roll cannot displace it.
  assert(typeof globalThis.CONFIG.Dice.rolls[0].safeRollSync === "function",
    "the registered roll class is found by capability");

  const r = foundryEvaluator("floor(@classes.cleric.level / 2)", ROLL_DATA);
  assert(r.ok === true && r.value === 3, "the collapse path returns a number when it can");
  assert(foundryEvaluator("1d6 + @abilities.wis.mod", ROLL_DATA).ok === false,
    "and declines a dice term, leaving the substituted text to stand");
  eq(foundryEvaluator("1d6 + @abilities.wis.mod", ROLL_DATA).text, "1d6 + 4",
    "which is exactly what gets written back");

  // The sandbox is what stops a buff description becoming a script.
  assert(foundryEvaluator("globalThis", ROLL_DATA).ok === false, "an identifier that is not a math function is refused");
  assert(foundryEvaluator("(() => 1)()", ROLL_DATA).ok === false, "so is anything that looks like code");
  assert(foundryEvaluator("@abilities.wis.mod / 0", ROLL_DATA).ok === false, "a non-finite result is not accepted");
}

console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
