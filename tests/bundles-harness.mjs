// Tests for scripts/bundles.js — reading pf1-buff-bundles' actor flag.
//
// Bundles belong to another module, so most of what matters here is what happens when that module
// is NOT installed, or when its data is older or messier than the current shape. None of those
// cases can be reproduced by hand in a live world, which is why they are all here.
//
// No globals needed: bundles.js reads an actor's own flag and nothing else.
//
// Run:  node tests/bundles-harness.mjs
import { Item } from "./mock-foundry.mjs";
import { FLAG_SCOPE } from "../scripts/aura-buff.js";
import { bundleByMemberId, bundlesForPicker, groupSchedules } from "../scripts/bundles.js";

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}
const eq = (a, b, msg) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)})`);

const buff = (id, name, { range, flags } = {}) => new Item({
  _id: id, name, type: "buff",
  system: range === undefined ? {} : { description: { value: `<p>Aura Range: ${range}</p>` } },
  flags: flags ? { [FLAG_SCOPE]: flags } : {},
});

/** An actor double carrying both the items and the bundles flag. */
const actorWith = (items, buffBundles) => ({
  id: "hostA", name: "Chad", items,
  getFlag: (scope, key) => (scope === FLAG_SCOPE && key === "buffBundles" ? buffBundles : undefined),
});

// =====================================================================
console.log("\nbundles — when pf1-buff-bundles is not installed, or has nothing to say");
{
  const items = [buff("b1", "Bless", { range: 30 })];
  eq(bundlesForPicker(actorWith(items, undefined)), [], "no flag at all yields no bundles");
  eq(bundlesForPicker(actorWith(items, {})), [], "an empty flag yields no bundles");
  eq(bundlesForPicker(actorWith(items, null)), [], "a null flag yields no bundles");
  eq(bundlesForPicker(actorWith(items, "nonsense")), [], "a corrupted non-object flag is ignored, not thrown on");
  eq(bundlesForPicker(actorWith(items, ["a"])), [], "an array is not a bundle map either");
  eq(bundlesForPicker(undefined), [], "no actor at all yields no bundles");

  // The panel path has to survive the same absence.
  eq([...bundleByMemberId(actorWith(items, undefined)).keys()], [], "bundleByMemberId is empty without the module");
}

console.log("\nbundles — resolving members");
{
  const own1 = buff("b1", "(CHAD) Buff #3", { range: 5 });
  const own2 = buff("b2", "(CHAD) Bless", { range: 30 });
  const counter = buff("b3", "Bless (Host Counter)", { range: 30, flags: { counterOf: "b2" } });
  const received = buff("b4", "Someone's Aura", { range: 10, flags: { link: { sourceActorId: "hostB" } } });
  const feat = new Item({ _id: "f1", name: "Power Attack", type: "feat", system: {} });
  const items = [own1, own2, counter, received, feat];

  const [bundle] = bundlesForPicker(actorWith(items, {
    bun1: { name: "(CHAD) Pre-Combat", memberIds: ["b1", "b2", "b3", "b4", "f1", "gone", "b1"] },
  }));

  eq(bundle.members.map(i => i.id), ["b1", "b2"], "only the buffs this host can actually distribute are members");
  eq(bundle.skipped.map(i => i.id), ["b3", "b4", "f1"],
    "a counter, a received copy and a non-buff are kept as skipped so the row can say so");
  eq(bundle.total, 5, "the count covers everything that resolved, matching what the sheet shows");
  assert(!bundle.members.concat(bundle.skipped).some(i => i.id === "gone"),
    "a member id that no longer resolves is dropped silently — bundles prune lazily");
  eq(bundle.members.filter(i => i.id === "b1").length, 1, "a duplicated member id is counted once");
  eq(bundle.tag, "CHAD", "the bundle's own name carries the tag, parsed the same way a buff's is");
}

console.log("\nbundles — the range summary");
{
  const items = [
    buff("b1", "Short", { range: 5 }),
    buff("b2", "Long", { range: 30 }),
    buff("b3", "Also short", { range: 5 }),
    buff("b4", "Unlimited", { range: 0 }),
    buff("b5", "No range line"),
  ];
  const [b] = bundlesForPicker(actorWith(items, {
    bun1: { name: "Mixed", memberIds: ["b1", "b2", "b3", "b4", "b5"] },
  }));

  eq(b.ranges, [5, 30, 0], "distinct ranges, finite ascending, with 0 (unlimited) last");
  eq(b.rangeless, 1,
    "a member with NO Aura Range line is counted apart — it skips the distance check and reaches the whole scene");

  const [tidy] = bundlesForPicker(actorWith(items, { bun1: { name: "Tidy", memberIds: ["b1", "b3"] } }));
  eq(tidy.ranges, [5], "members that agree collapse to one range");
  eq(tidy.rangeless, 0, "and nothing to warn about");
}

console.log("\nbundles — shape and ordering");
{
  const items = [buff("b1", "A", { range: 5 }), buff("b2", "B", { range: 5 })];
  const bundles = bundlesForPicker(actorWith(items, {
    z: { name: "Zebra", memberIds: ["b1"] },
    a: { name: "Aardvark", memberIds: ["b2"] },
    n: { memberIds: [] },
  }));

  eq(bundles.map(b => b.name), ["Aardvark", "Bundle", "Zebra"],
    "sorted by name, with an unnamed bundle falling back to 'Bundle'");
  eq(bundles.find(b => b.name === "Bundle").tag, null, "an untagged bundle has a null tag, so it lands in the UNTAGGED chip");
  eq(bundles.find(b => b.name === "Bundle").members, [], "an empty bundle resolves to no members rather than being dropped");

  const byMember = bundleByMemberId(actorWith(items, { z: { name: "Zebra", memberIds: ["b1", "b2"] } }));
  eq(byMember.get("b1"), { id: "z", name: "Zebra", size: 2 }, "each member maps back to its bundle");
  eq(byMember.get("b2").size, 2, "size counts the DISTRIBUTABLE members, which is what 'the whole bundle' means");
}

console.log("\nbundles — size ignores members that cannot be distributed");
{
  const items = [
    buff("b1", "Own", { range: 5 }),
    buff("b2", "Received", { range: 5, flags: { link: { sourceActorId: "hostB" } } }),
  ];
  const byMember = bundleByMemberId(actorWith(items, { z: { name: "Z", memberIds: ["b1", "b2"] } }));
  eq(byMember.get("b1").size, 1,
    "a bundle of one distributable buff plus one received copy is 'whole' at one — otherwise the panel could never group it");
  assert(byMember.get("b2") === undefined, "a received copy is not mapped to the bundle at all");
}

// =====================================================================
// groupSchedules — when the panel is allowed to show one row for several buffs
// =====================================================================
const row = (buffId, recipientIds, bundle = null) => ({
  buffId, hostActorId: "hostA", bundle,
  recipients: recipientIds.map(id => ({ id, name: id.toUpperCase() })),
});
const PRE = { id: "bun1", name: "Pre-Combat", size: 3 };

console.log("\ngroupSchedules — without bundles at all");
{
  const g = groupSchedules([row("b1", ["a1"]), row("b2", ["a1"])]);
  eq(g.map(x => x.kind), ["single", "single"], "every row stands alone when nothing is bundled");
  eq(g.map(x => x.rows.length), [1, 1], "one row each");
}

console.log("\ngroupSchedules — a bundle acting as a unit");
{
  const g = groupSchedules([
    row("b1", ["a1", "a2"], PRE), row("b2", ["a2", "a1"], PRE), row("b3", ["a1", "a2"], PRE),
  ]);
  assert(g.length === 1 && g[0].kind === "bundle", "all three members collapse into one group");
  assert(g[0].unified === true, "unified: every member scheduled, all to the same people");
  eq(g[0].name, "Pre-Combat", "the group carries the bundle's name");
  assert(g[0].rows.length === 3, "and keeps every row, so one ✕ can revoke them together");
}

console.log("\ngroupSchedules — the cases that must NOT collapse");
{
  // The scenario from the design discussion: three members go to Bob, the fourth also to Alice.
  const partial = groupSchedules([
    row("b1", ["bob"], PRE), row("b2", ["bob"], PRE), row("b3", ["bob", "alice"], PRE),
  ]);
  assert(partial[0].unified === false,
    "members scheduled to DIFFERENT people are not a unit — one ✕ would revoke what the bundle never set");

  const incomplete = groupSchedules([row("b1", ["bob"], PRE), row("b2", ["bob"], PRE)]);
  assert(incomplete[0].unified === false,
    "2 of a 3-member bundle is not a unit either — the third was never distributed");
  eq(incomplete[0].rows.length, 2, "but the rows are still grouped, so the panel can name the bundle");
}

console.log("\ngroupSchedules — mixed worlds");
{
  const other = { id: "bun2", name: "Rage", size: 1 };
  const g = groupSchedules([
    row("b0", ["a1"]),
    row("b1", ["a1"], PRE), row("b2", ["a1"], PRE), row("b3", ["a1"], PRE),
    row("b9", ["a1"], other),
  ]);
  eq(g.map(x => x.kind), ["single", "bundle", "bundle"], "singles and bundles coexist, in the order they appeared");
  assert(g[1].unified && g[2].unified, "each bundle is judged on its own members");

  // Same bundle id on two different hosts must never merge — bundles are per-actor.
  const twoHosts = groupSchedules([
    { ...row("b1", ["a1"], PRE), hostActorId: "hostA" },
    { ...row("b2", ["a1"], PRE), hostActorId: "hostB" },
  ]);
  eq(twoHosts.length, 2, "the same bundle id on two actors stays two groups");
}

console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
