// Invariants for the picker's buff list — scripts/aura-buff.js groupBuffsForPicker().
//
// This is the harness for the bug that motivated the whole change. A survey of the live
// `development` world found six buffs with a live schedule and only TWO of them reachable in the
// picker; the other four were hidden by a filter that ANDed three rules together. Since the
// picker is the only way to revoke a distribution, a filter that can hide one is a trapdoor, and
// `(COUNTER) Aid Another` was sitting on eight recipients with no way to take it back.
//
// The fixtures below are those six schedules, plus the shapes that used to be swept up with them.
//
// Run:  node tests/picker-harness.mjs
import { Item } from "./mock-foundry.mjs";
import {
  UNTAGGED, UNTAGGED_LABEL, buffNameMatchesTokenName, groupBuffsForPicker, parseTag,
  sectionsToRender, tagLabel,
} from "../scripts/aura-buff.js";

const SCOPE = "world";

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}

// ---------- fixtures ----------
const buff = (name, flags = {}) => new Item({ name, type: "buff", system: { active: true }, flags: { [SCOPE]: flags } });
const actorWith = (...items) => ({ name: "Fixture", items });
const named = (g, name) => g.groups.flatMap(x => x.buffs).some(b => b.name === name);
const groupNames = (g) => g.groups.map(x => x.tag);
const inGroup = (g, tag) => (g.groups.find(x => x.tag === tag)?.buffs ?? []).map(b => b.name);

// The three hosts from the survey. Chad carries buffs for more than one identity, which is
// exactly the case the old name filter could not express.
const chad = actorWith(
  buff("(CHAD) Buff #3", { eligibleActors: ["a1", "a2"] }),
  buff("(CHAD) CountA Buff"),
  buff("(STATS) Test Buff Oth", { eligibleActors: ["a1", "a2"] }),
  buff("(TAD) Buff #1"),
  buff("Plain untagged buff"),
  // Engine-generated. Distributing it would cancel the buff for everyone.
  buff("(CHAD) Buff #3 (Host Counter)", { counterOf: "someBuffId" }),
  // A copy Chad RECEIVED from somebody else's aura. Not his to share.
  buff("(PASCAL) Aid Another", { link: { sourceActorId: "pascal", sourceTokenId: "tP", range: 30 } }),
);

const pascal = actorWith(
  buff("(PASCAL) Aid Another", { eligibleActors: ["a1", "a2"] }),
  buff("(COUNTER)  Aid Another", { eligibleActors: ["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8"] }),
);

const shifter = actorWith(
  buff("(CHAD) Buff #3", { eligibleActors: ["a1", "a2"] }),
  buff("(TAD) Buff #1", { eligibleActors: ["a1", "a2"] }),
);

// =====================================================================
console.log("\nparseTag");
{
  assert(parseTag("(CHAD) Buff #3") === "CHAD", "reads a leading tag, as the live world writes them");
  assert(parseTag("Bless (BLESS)") === "BLESS", "reads a trailing tag, as the README documents them");
  assert(parseTag("(COUNTER)  Aid Another") === "COUNTER", "COUNTER is just a tag like any other");
  assert(parseTag("Plain buff") === null, "no tag reads null");
  assert(parseTag("(lower) buff") === null, "lower case is not a tag — the convention is all-caps");
}

console.log("\nExclusions are by FLAG, never by name");
{
  const g = groupBuffsForPicker(chad, { name: "Chad" });
  assert(!named(g, "(CHAD) Buff #3 (Host Counter)"), "an engine-generated Host Counter never appears");
  assert(!named(g, "(PASCAL) Aid Another"), "a granted copy this actor RECEIVED never appears");
  assert(g.total === 5, `the five distributable buffs remain (got ${g.total})`);

  // The regression that started all of this. Under the old rule any buff whose name contained
  // the word "counter" was dropped, so `(CHAD) CountA Buff` survived on a technicality while
  // Pascal's `(COUNTER) Aid Another` — a real schedule with eight recipients — did not.
  assert(named(g, "(CHAD) CountA Buff"), "an innocent buff whose name merely resembles 'counter' appears");
  const p = groupBuffsForPicker(pascal, { name: "Pascal Warner" });
  assert(named(p, "(COUNTER)  Aid Another"),
    "(COUNTER) Aid Another appears — it is only a counter if the engine says so, via counterOf");
}

console.log("\nGrouping by tag");
{
  const g = groupBuffsForPicker(chad, { name: "Chad" });
  assert(JSON.stringify(groupNames(g)) === JSON.stringify(["SCHEDULED", "CHAD", "STATS", "TAD", UNTAGGED]),
    `SCHEDULED first, then tags alphabetically, untagged last (got ${groupNames(g).join(", ")})`);
  assert(JSON.stringify(inGroup(g, "CHAD")) === JSON.stringify(["(CHAD) Buff #3", "(CHAD) CountA Buff"]),
    `Chad's own tag holds both of his buffs (got ${inGroup(g, "CHAD").join(", ")})`);
  assert(inGroup(g, UNTAGGED).length === 1, "the untagged buff gets its own bucket rather than vanishing");
  assert(g.chips.map(c => c.tag).join(",") === `CHAD,STATS,TAD,${UNTAGGED}`,
    `one chip per distinct tag found on this actor (got ${g.chips.map(c => c.tag).join(",")})`);
  assert(g.chips.find(c => c.tag === "CHAD").scheduled === 1,
    "a chip knows how many of its buffs are live, so the row can show it");
}

console.log("\nThe invariant: a scheduled buff is ALWAYS rendered");
{
  // Every one of the six live schedules from the survey. Two were reachable before; the test is
  // that all six are now, and that no chip state or search text can take that away.
  const cases = [
    [chad, "Chad", "(CHAD) Buff #3"],
    [chad, "Chad", "(STATS) Test Buff Oth"],
    [pascal, "Pascal Warner", "(PASCAL) Aid Another"],
    [pascal, "Pascal Warner", "(COUNTER)  Aid Another"],
    [shifter, "shifter_test", "(CHAD) Buff #3"],
    [shifter, "shifter_test", "(TAD) Buff #1"],
  ];
  for (const [actor, tokenName, name] of cases) {
    const g = groupBuffsForPicker(actor, { name: tokenName });
    const sched = g.groups.find(x => x.always);
    assert(sched?.buffs.some(b => b.name === name),
      `${tokenName}: "${name}" is in the SCHEDULED section`);
  }

  const g = groupBuffsForPicker(pascal, { name: "Pascal Warner" });
  assert(g.groups[0].always === true, "the SCHEDULED group is flagged always, so no filter can drop it");
  assert(g.groups[0].buffs.length === 2, `both of Pascal's live schedules are in it (got ${g.groups[0].buffs.length})`);
  assert(g.scheduled.length === 2, "and are reachable directly as `scheduled`");
}

console.log("\nPreselection is a hint, not a gate");
{
  const g = groupBuffsForPicker(chad, { name: "Chad" });
  assert(JSON.stringify(g.preselected) === JSON.stringify(["CHAD"]),
    `Chad's token preselects the CHAD chip (got ${g.preselected.join(", ")})`);
  assert(!g.preselected.includes(UNTAGGED),
    "untagged is never preselected, so the default view matches what the old filter showed");
  // The other tags are still THERE — that is the entire change. They are one click away rather
  // than unreachable.
  assert(g.chips.length === 4, `every tag is offered, not just the preselected one (got ${g.chips.length})`);

  // A token carrying somebody else's tags — a shapeshifter's borrowed forms. Nothing matches its
  // name, so rather than opening to nothing (or, as it used to, to EVERYTHING including untagged)
  // it falls back to every real tag it has.
  const s = groupBuffsForPicker(shifter, { name: "shifter_test" });
  assert(JSON.stringify([...s.preselected].sort()) === JSON.stringify(["CHAD", "TAD"]),
    `a token whose name matches no buff preselects every real tag it has (got ${s.preselected.join(", ")})`);
  assert(!s.preselected.includes(UNTAGGED), "and still never untagged");
  assert(s.groups.find(x => x.always)?.buffs.length === 2,
    "and both of its schedules are still shown, because SCHEDULED ignores preselection entirely");
}

console.log("\nUntagged is never preselected, even when it is all there is");
{
  const onlyUntagged = actorWith(buff("Plain buff one"), buff("Plain buff two"));
  const g = groupBuffsForPicker(onlyUntagged, { name: "Nobody Special" });
  assert(g.chips.length === 1 && g.chips[0].tag === UNTAGGED,
    `the only chip offered is untagged (got ${g.chips.map(c => c.tag).join(", ")})`);
  assert(g.preselected.length === 0,
    `preselected is still empty (got ${g.preselected.join(", ")})`);
  // The consequence, and the point: this actor opens to an empty list and a message naming the
  // chip. Distributing a buff nobody bothered to tag stays a deliberate click.
  assert(sectionsToRender(g, new Set(g.preselected), "").length === 0,
    "so nothing renders until that chip is clicked");
  assert(sectionsToRender(g, new Set([UNTAGGED]), "").flatMap(s2 => s2.buffs).length === 2,
    "and clicking it shows both buffs");
}

console.log("\nUNTAGGED: keyed by a sentinel, labelled like every other tag");
{
  // The sentinel and its label MUST stay different strings, and this is the assertion that says
  // why. `parseTag` only ever yields bare all-caps, so `(untagged)` cannot be produced from a buff
  // name and cannot collide. Renaming the constant to the label would put a buff called
  // `(UNTAGGED) Foo` in the no-tag bucket — a buff hidden inside a category, which is the exact
  // trapdoor the chip row exists to close.
  assert(parseTag("(UNTAGGED) Foo") === "UNTAGGED", "a buff can legitimately be tagged UNTAGGED");
  assert(parseTag("(UNTAGGED) Foo") !== UNTAGGED, "and that tag is NOT the no-tag sentinel");
  assert(parseTag("Plain untagged buff") === null, "while a lowercase word in a name is not a tag at all");

  assert(tagLabel(UNTAGGED) === UNTAGGED_LABEL, "the sentinel is displayed as UNTAGGED");
  assert(tagLabel("CHAD") === "CHAD", "a real tag is displayed unchanged");
  assert(tagLabel(parseTag("(UNTAGGED) Foo")) === UNTAGGED_LABEL,
    "so the real tag and the bucket read identically on screen — they are told apart by key, not label");

  const g = groupBuffsForPicker(actorWith(buff("Plain buff"), buff("(UNTAGGED) Foo")), { name: "Nobody" });
  assert(g.chips.length === 2, `they get two separate chips (got ${g.chips.map(c => c.tag).join(", ")})`);
  assert(sectionsToRender(g, new Set(["UNTAGGED"]), "").flatMap(s => s.buffs).map(b => b.name)
    .join() === "(UNTAGGED) Foo", "and clicking the real tag's chip shows only its own buff");
}

console.log("\nsectionsToRender: chips filter, SCHEDULED is never its business");
{
  const g = groupBuffsForPicker(chad, { name: "Chad" });

  // The rule this whole change turns on. It used to be the inverse — an empty set meant "no
  // filter", which is how a token matching no tag opened to every buff on the sheet.
  assert(sectionsToRender(g, new Set(), "").length === 0,
    "no active chip renders no tag group");
  assert(sectionsToRender(g, new Set(["CHAD"]), "").map(s2 => s2.title).join() === "CHAD",
    "one active chip renders exactly that group");
  assert(sectionsToRender(g, new Set(["CHAD", "TAD"]), "").length === 2,
    "two active chips render two groups");

  // Never SCHEDULED — that group is the caller's to prepend, so no filter written here can drop it.
  assert(sectionsToRender(g, new Set(["CHAD", "STATS", "TAD", UNTAGGED]), "")
    .every(s2 => s2.title !== "SCHEDULED"), "the SCHEDULED group is never returned by the filter");
  // ...and a scheduled buff is not repeated inside its own tag group either.
  assert(!sectionsToRender(g, new Set(["CHAD"]), "").flatMap(s2 => s2.buffs)
    .some(b => b.name === "(CHAD) Buff #3"), "a scheduled buff is not listed twice");

  assert(sectionsToRender(g, new Set(["CHAD"]), "counta").flatMap(s2 => s2.buffs).length === 1,
    "search narrows within an active chip");
  assert(sectionsToRender(g, new Set(["CHAD"]), "zzz").length === 0,
    "a search matching nothing yields no group");
  assert(sectionsToRender(g, new Set(["STATS"]), "counta").length === 0,
    "search cannot reach into a chip that is switched off");
}

console.log("\nbuffNameMatchesTokenName kept verbatim");
{
  assert(buffNameMatchesTokenName("(CHAD) Buff #3", "Chad") === true, "matches on a word in the name");
  assert(buffNameMatchesTokenName("Bless (BLESS)", "Bless the Cleric") === true, "matches after stripping a trailing tag");
  assert(buffNameMatchesTokenName("(TAD) Buff #1", "Chad") === false, "does not match an unrelated token");
  assert(buffNameMatchesTokenName("Ox", "Chad") === false, "a two-letter word is below the 3-letter threshold");
  // The one rule that is NOT preserved: it used to hard-reject any name containing "counter",
  // which is what made a real schedule unreachable. As a preselect hint that rule has no reason
  // to exist, and exclusion is the counterOf flag's job now.
  assert(buffNameMatchesTokenName("(COUNTER) Aid Another", "Counter Golem") === true,
    "the word 'counter' no longer disqualifies a name from matching");
}

console.log("\nEdge cases");
{
  const empty = groupBuffsForPicker(actorWith(), { name: "Nobody" });
  assert(empty.total === 0 && empty.groups.length === 0,
    "an actor with no buffs yields an empty grouping rather than throwing");
  const onlyReceived = groupBuffsForPicker(
    actorWith(buff("(X) Given", { link: { sourceActorId: "z" } })), { name: "Nobody" });
  assert(onlyReceived.total === 0, "an actor holding only received copies has nothing to distribute");
  const nonBuff = groupBuffsForPicker(
    actorWith(new Item({ name: "Power Attack", type: "feat", system: {} })), { name: "X" });
  assert(nonBuff.total === 0, "non-buff items are never candidates");
}

console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
