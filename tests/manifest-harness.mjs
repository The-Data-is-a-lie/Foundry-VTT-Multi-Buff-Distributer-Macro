// Checks module.json against what is actually on disk and in the code.
//
// Every failure here is one Foundry only reports at load time, on somebody else's machine: a
// styles path that 404s, a pack directory that was never built, a socket flag that silently
// stops cross-client messages being relayed, or an id that no longer matches the one the code
// registers its settings under.
//
// Run:  node tests/manifest-harness.mjs
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { FLAG_SCOPE } from "../scripts/aura-buff.js";
import { MODULE_ID, SOCKET_CHANNEL } from "../scripts/reconciler.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => JSON.parse(readFileSync(path.join(ROOT, p), "utf8"));

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log(`  ✅ ${msg}`); }
  else { fail++; console.log(`  ❌ ${msg}`); }
}

const manifest = read("module.json");
const pkg = read("package.json");

console.log("\nIdentity");
{
  assert(manifest.id === MODULE_ID,
    `module.json id matches the one the code uses (${manifest.id} vs ${MODULE_ID})`);
  // Foundry discovers modules by scanning Data/modules/*/module.json and validates the id
  // against the directory it was found in. A mismatch is not a warning — the package is skipped
  // outright, and the only sign is one line in the server log. Nothing else in this file would
  // catch it, because every declared path still resolves perfectly well from the wrong folder.
  assert(path.basename(ROOT) === manifest.id,
    `the install directory is named after the module id (dir "${path.basename(ROOT)}" vs id "${manifest.id}")`);
  assert(SOCKET_CHANNEL === `module.${manifest.id}`,
    `the socket channel is the module's own (${SOCKET_CHANNEL})`);
  // Without this Foundry does NOT relay module.<id> messages: they emit locally and reach
  // nobody, which is the exact failure the macro version had to route around the system channel
  // to avoid. It fails silently, so it is asserted here rather than discovered in play.
  assert(manifest.socket === true, `"socket": true is declared (got ${manifest.socket})`);
  assert(pkg.version === manifest.version,
    `package.json and module.json agree on the version (${pkg.version} vs ${manifest.version})`);
  assert(pkg.name === manifest.id, `package.json name matches the module id (${pkg.name})`);
}

console.log("\nDeclared files exist");
{
  for (const p of manifest.esmodules ?? []) assert(existsSync(path.join(ROOT, p)), `esmodule ${p}`);
  for (const p of manifest.styles ?? []) assert(existsSync(path.join(ROOT, p)), `style ${p}`);
  for (const pack of manifest.packs ?? []) {
    assert(existsSync(path.join(ROOT, pack.path)), `pack ${pack.path}`);
    // A LevelDB directory Foundry can open always has a CURRENT pointer; an empty folder loads
    // as a pack with nothing in it, which looks like a working install until someone opens it.
    assert(existsSync(path.join(ROOT, pack.path, "CURRENT")), `pack ${pack.path} is a built LevelDB store`);
    assert(pack.system === "pf1", `pack ${pack.name} is scoped to the pf1 system`);
  }
}

console.log("\nCompatibility");
{
  // The primary movement path is the v13 moveToken hook, so v13 is a floor, not a preference.
  assert(Number(manifest.compatibility?.minimum) >= 13,
    `core minimum is at least 13 (got ${manifest.compatibility?.minimum})`);
  assert(manifest.relationships?.systems?.some(s => s.id === "pf1"),
    "declares a relationship to the pf1 system");
  // Removed from the manifest schema in v10; leaving them behind is how a manifest starts
  // failing validation on a future core release.
  for (const dead of ["minimumCoreVersion", "compatibleCoreVersion", "system"]) {
    assert(manifest[dead] === undefined, `no legacy "${dead}" field`);
  }
}

console.log("\nFlag scope");
{
  // Schedules, links and counters live under scope "world" PERMANENTLY. Changing it would
  // orphan every existing schedule in every live world, silently — the buffs would simply stop
  // being distributed with no error anywhere. This assertion is the tripwire.
  assert(FLAG_SCOPE === "world", `FLAG_SCOPE is still "world" (got "${FLAG_SCOPE}")`);
}

console.log("\nCompendium macro source");
{
  const docs = read("build/macro-pack-source.json");
  assert(Array.isArray(docs) && docs.length > 0, "the pack source is a non-empty array");
  for (const d of docs) {
    // Foundry ids are exactly 16 characters of its own alphabet; a shorter one loads but
    // collides badly on import.
    assert(/^[A-Za-z0-9]{16}$/.test(d._id ?? ""), `${d.name}: _id is 16 alphanumerics (${d._id})`);
    assert(d.command?.includes(`"${MODULE_ID}"`),
      `${d.name}: the macro calls this module by its real id`);
    assert(d.command?.includes("openPicker"), `${d.name}: the macro opens the picker`);
  }
}

// Foundry loads scripts/main.js, which pulls in every other file. One that does not parse, or that
// reaches for a global at import time, takes the whole module down at world load — one line in the
// console and no buttons anywhere. picker.js and main.js are imported by no other harness (there is
// no Dialog or DOM to import them into), so for those two this is the only automated check that
// they are even syntactically valid.
console.log("\nEvery shipped module loads");
{
  // Installed here rather than at the top because the static imports above deliberately run
  // without globals — that they can is itself part of what this file asserts.
  const { installFoundryMocks } = await import("./mock-foundry.mjs");
  installFoundryMocks();

  // Read from disk rather than listed, so a new file under scripts/ is covered the day it lands.
  for (const file of readdirSync(path.join(ROOT, "scripts")).filter(f => f.endsWith(".js")).sort()) {
    try {
      await import(`../scripts/${file}`);
      assert(true, `scripts/${file} imports`);
    } catch (e) {
      assert(false, `scripts/${file} imports (${e?.message ?? e})`);
    }
  }
}

console.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
