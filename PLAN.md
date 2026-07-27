# Convert the Aura Distributor macros into a Foundry module

## Context

This repo ships two PF1e macros that must be pasted into a world by hand: `aura-distributor.js`
(1022 lines — the reconciliation engine) and `multi-buff-distributor.js` (555 lines — the picker
UI). The engine is well-built, but four of its ugliest mechanisms exist *only* because a macro has
no package identity:

| Hack | Where | Why it exists |
|---|---|---|
| Socket on `system.pf1` + payload namespacing | `aura-distributor.js:19-25` | A macro can't own a `module.*` channel — the comment says so |
| `Hooks.off` loop before registering 8 hooks | `:868-895` | Re-running a macro double-registers |
| `game.settings.settings.has()` guard | `:41` | Re-registering a setting throws |
| Settings under `game.system.id` | `:39` | No namespace of its own |
| `game.pf1AuraEngineActiveV18` global | `:1021`, checked at `multi-buff-distributor.js:12` | Version baked into a flag name — a silent manual sync point |

A module deletes all of it, auto-loads for every client, versions through a manifest URL, and stops
the copy-paste. The marginal cost is small because this repo can **join an existing house pattern**:
`Data/modules/pf1-conditional-applier` and `Data/pf1-buff-bundles` are already plain-ESM, no-bundler
modules with a `scripts/main.js` entry, an API on `game.modules.get(id).api`, settings in
`Hooks.once("init")`, a `private: true` dev-only `package.json`, and a shared `release.ps1`.

### The second problem, found while planning

The user's actual goal is **"anyone should be able to put buffs/debuffs onto anything."** The engine
already supports this completely — its only gate for "this is an aura host" is a non-empty
`eligibleActors` flag (`aura-distributor.js:463-464`), and `computePlan` skips the distance check
entirely when range is `null` or `0` (`:597`), so a plain buff with no `Aura Range:` line is simply
handed to everyone scheduled, anywhere on the scene.

**The picker is what blocks it.** Its buff list ANDs three rules at `multi-buff-distributor.js:54-57`:

| # | Rule | Verdict |
|---|---|---|
| a | Name contains uppercase `(TAG)` | **Keep.** It is the "I meant to share this" marker |
| b | Token's name must contain the buff's name or a ≥3-letter word from it (`:31-43`) | **Keep the intent, fix the mechanism.** One actor legitimately holds buffs for several identities |
| c | Buff name must not contain the word `"counter"` (`:38`) | **Keep the intent, fix the mechanism.** It matches innocent bystanders |

A survey of the live `development` world (167 buff items, 42 tagged, 39 with `Aura Range:`) found
**only 2 of the 6 buffs with a live schedule are reachable in the picker**:

```
 EDITABLE   (CHAD) Buff #3          on Chad             (2 live recipients)
 INVISIBLE  (STATS) Test Buff Oth   on Chad             (2 live recipients)
 EDITABLE   (PASCAL) Aid Another    on Pascal Warner    (2 live recipients)
 INVISIBLE  (COUNTER)  Aid Another  on Pascal Warner    (8 live recipients)
 INVISIBLE  (CHAD) Buff #3          on shifter_test     (2 live recipients)
 INVISIBLE  (TAD) Buff #1           on shifter_test     (2 live recipients)
```

The picker is the only way to revoke a distribution, so a filter that can hide one is a trapdoor.
`(COUNTER) Aid Another` is hidden from 8 recipients purely because the word "counter" appears in its
name, while the engine's own precise marker — the `counterOf` flag it sets at `:255` — goes unread.

**Intended outcome:** an installable `pf1-aura-distributor` v1.0.0 where any player can put any buff
on anyone, nothing scheduled can ever become invisible, and a non-GM's save reports real success or
real failure instead of always claiming success.

### Decisions (settled with the user)

1. **Module id `pf1-aura-distributor`** — frozen forever; it is the socket channel, the settings
   namespace, and the install directory name.
2. **Buff list = tag chips.** Keep the naming convention and the default view; make the other tags
   one click away instead of invisible. No data migration.
3. **ApplicationV2 rewrite stays deferred.** Chips bolt onto the existing `Dialog`; the recipient
   panels are untouched.
4. **No ownership checks in the GM broker.** Anyone can put buffs on anything, by design.
5. **Host selection unchanged** — still exactly one controlled token.
6. **Four entry points** — Token HUD, actor sheet header, keybinding, compendium macro.
7. **Ship a live-schedules overview** with revoke.
8. **Full conversion through release.**

---

## Guiding principles

- **Deep modules**: a lot of behaviour behind a small interface. Apply the deletion test to every
  file — if deleting it makes complexity vanish, it was a pass-through.
- **One adapter means a hypothetical seam; two means a real one.** Don't split `reconciler.js`
  just because it's big.
- **Supervised campaign** (OKF, *large-scale-refactors-and-migrations*): bounded steps, each verified
  before the next. **Pure moves and behaviour changes never share a step.**

---

## Target layout

```
Data/modules/pf1-aura-distributor/       <- must live here; id == folder name
  module.json
  package.json         private: true, dev tooling only, nothing ships
  README.md            already exists (91 lines) — rewrite, don't create
  changelog.md  LICENSE  .gitignore
  release.ps1          copy of Data/modules/release.ps1, retargeted
  build/
    pack_macro_pack.js      copied from pf1-conditional-applier/build/
    macro-pack-source.json  the one-line launcher macro
  scripts/
    main.js            lifecycle, settings, API, entry points
    aura-buff.js       control-syntax dialect, flag accessors, tag parsing  (pure)
    derive.js          host buff -> granted copy / host counter             (pure)
    gm-broker.js       request/response broker over module.<id>
    reconciler.js      snapshot -> plan -> apply, queue, audit, sweeps
    picker.js          the Dialog + chip row
    overview.js        live-schedules panel
  styles/
    picker.css         extracted from the inline <style>, scoped
  packs/macros/        generated; "Distribute Aura Buffs"
  tests/
    mock-foundry.mjs   installs globalThis.game/canvas/Hooks/...
    aura-harness.mjs   correctness scenarios (substance unchanged)
    perf-harness.mjs   cost budgets (substance unchanged)
    picker-harness.mjs tag grouping + visibility invariants (new)
    manifest-harness.mjs
```

`Other/` (stale `V2_*` branch, different flag keys) is **deleted**. `tests/bundles-harness.mjs`
tests a *sibling repo's* macro via `../../Foundry_VTT_Pf_1e_Handy_Macros/Buff_Bundles.JS` (`:14`) and
hard-fails on a fresh clone — it **moves to the `pf1-buff-bundles` repo** (which has no tests today),
retargeted at `scripts/buff-bundles.js`. It is untracked, so no history is lost.

**No bundler.** Foundry serves ESM natively, there are zero runtime dependencies, DevTools shows real
filenames, `release.ps1` stays a plain `Compress-Archive`, and the harnesses keep testing the exact
files Foundry loads. Both sibling modules do this. `classic-level` is a devDependency for the macro
packer only.

### Why each split earns its place

| File | Interface | What varies across the seam |
|---|---|---|
| `main.js` | nothing exported; `init` registers settings + API + entry points, `ready` activates | *Entry* vs *behaviour*. Enforces the invariant that **no other file touches `Hooks`, `game.settings.register` or `setInterval` at import time** — what makes every other file importable into Node |
| `aura-buff.js` | `getAuraRange`, `hasOnlyOthers`, `stripControlSyntax`, `isBuffActive`, `FLAG_SCOPE`, `linkOf`, `eligibleOf`, `counterOfId`, `parseTag`, `groupBuffsForPicker` | **The encoding of engine control data.** Today regex-scraped from HTML and stored under `flags.world`. Any future move to real flags is a one-file change |
| `derive.js` | `resolveFormulas`, `grantData`, `counterData` | **Derivation policy** — lean vs full description, negate vs copy. Two implementations already exist (`:257-321` negation, `:505-527` copy) |
| `gm-broker.js` | `createBroker({channel, handlers, timeoutMs})` | **Who executes the write** — local active GM or remote. Both paths exist today, tangled at `:651-668` |
| `reconciler.js` | `activate`, `deactivate`, `request`, `idle`, `force`, `auditTick`, `cleanupOrphans`, `rebuildGrantedCopies`, `ensureCounter`, `stats` | — |
| `picker.js` | `openPicker(token)` | — |
| `overview.js` | `openOverview()`, `liveSchedules()` | **Read model vs write model.** `liveSchedules()` is the shared index; the panel is one consumer, `cleanupOrphans` is the other |

**Deliberately not split further.** `plan.js` / `audit.js` both fail the deletion test today:
`computePlan` reaches `pairDistance`/`auraRangeOf`/`grantDataFor`, which read the snapshot's private
memo maps (`snap._dist/_range/_data`, `:477-527`) — splitting exports three helpers *and* the memo
protocol for a seam nothing varies across. And `evictStaleSessionState` (`:932-941`) touches
`__flipLock` and `__lastPos` while `rebuildGrantedCopies` (`:789-819`) deliberately clears both —
same subsystem's state, not accidental coupling.

---

## The picker's buff list

Replace the AND-filter at `multi-buff-distributor.js:54-57` with **grouping plus a chip row.**

```
Host: Chad                                        34 buffs
Tags  [ CHAD ✓ ]  [ STATS ]  [ TAD ]  [ untagged ]
Search ________________________________________

SCHEDULED                      ← always shown, ignores chips
  (STATS) Test Buff Oth   100 ft   → 2 recipients
CHAD
  (CHAD) Buff #3            5 ft
  (CHAD) CountA Buff           ∞
```

`groupBuffsForPicker(actor, token)` in `aura-buff.js` returns `{ chips, groups, preselected }`:

1. **Exclude by flag, never by name.** Drop anything with `counterOf` (engine-generated Host
   Counters, `:255`) or `link` (granted copies this actor *received* — not theirs to share). Both
   markers are exact and set by the engine itself. This replaces rule (c) and fixes
   `(COUNTER) Aid Another`; it is also newly *required*, since a list that no longer filters by name
   would otherwise show every granted copy the character is currently receiving.
2. **Group by tag.** `parseTag(name)` extracts the leading `(TAG)`; untagged buffs go in their own
   bucket. Chips are the distinct tags found on this actor.
3. **Preselect** the chip that today's `buffNameMatchesTokenName` (`:31-43`, kept verbatim) would
   have chosen for this token. The default view is therefore byte-for-byte what it is today — the
   function stops being a gate and becomes a hint.
4. **Invariant: a buff with a non-empty `eligibleActors` always renders**, in a `SCHEDULED` section
   at the top, regardless of chip state or search text. This is what makes an unrevokable
   distribution structurally impossible, and it is the single most important line in the change.
5. The hard bail at `:58-61` becomes an empty state showing the chip row, not a closed dialog.

Untouched: `renderSearch`, `renderScene`, `renderSelectedList`, the `targetToken` hook, and the
ResizeObserver/MutationObserver bounds machinery. Only `renderTogglePane` and the list markup change.

---

## Entry points

All four call the same `api.openPicker(token)`, mirroring `pf1-conditional-applier/scripts/main.js`
where `apply()` is reached three equivalent ways and resolves its own actor when given none.

| Surface | Host resolution | Notes |
|---|---|---|
| **Token HUD** | unambiguous — you clicked it | `Hooks.on("renderTokenHUD")`. The cleanest match for a token-scoped feature; no fallback needed |
| **Actor sheet header** | `actor.getActiveTokens()`; one → use it, several → chooser, none → notify | `renderActorSheet` **and** `renderActorSheetV2` (pf1 on v13 fires the latter), injected into `.window-header` exactly as `onRenderActorSheet` does |
| **Keybinding** | `canvas.tokens.controlled[0]`, else chooser | `game.keybindings.register` with `editable: []` so it never collides |
| **Compendium macro** | same as keybinding | One-liner in `packs/macros`, `ownership: { PLAYER: "OBSERVER" }` so players get it automatically |

Sheet and HUD buttons are gated on `actor.isOwner` (matching the sibling module) — consistent with
host-must-be-a-controlled-token. Placement of the sheet button is behind a world setting, defaulting
on, with `rerenderActorSheets` as the `onChange`.

---

## Live-schedules overview

`liveSchedules()` walks every actor collecting buffs with a non-empty `eligibleActors`, reusing the
actor walk already written for `cleanupOrphans` (`:726-760`) and the `allActors()` helper (`:720-724`)
that reads both a Foundry Collection and a plain Map. `openOverview()` renders it with a revoke
button per row that calls the broker's `unschedule`.

```
AURA DISTRIBUTOR — live schedules
HOST            BUFF                RANGE   →
 Chad           (CHAD) Buff #3        5ft   2  [✕]
 Pascal Warner  (COUNTER) Aid Anot     —    8  [✕]
 ...
6 schedules • 18 granted copies live
```

GM-only, opened from module settings and `api.openOverview()`. This is the backstop that guarantees
nothing is ever distributed without being visible somewhere.

---

## `module.json`

```json
{
  "id": "pf1-aura-distributor",
  "title": "PF1 Aura Distributor",
  "description": "Aura buffs for Pathfinder 1e. Mark a buff with an aura range, schedule who it applies to, and the module keeps granted copies in sync as tokens move — with edge hysteresis, a coalesced reconcile queue and a GM-side audit backstop.",
  "version": "1.0.0",
  "author": "TableTopSoftware",
  "authors": [{ "name": "TableTopSoftware", "url": "https://github.com/The-Data-is-a-lie" }],
  "esmodules": ["scripts/main.js"],
  "styles": ["styles/picker.css"],
  "socket": true,
  "packs": [
    { "name": "macros", "label": "Aura Distributor", "path": "packs/macros",
      "type": "Macro", "system": "pf1",
      "ownership": { "PLAYER": "OBSERVER", "ASSISTANT": "OWNER" } }
  ],
  "relationships": {
    "systems": [{ "id": "pf1", "type": "system", "compatibility": { "minimum": "11" } }]
  },
  "compatibility": { "minimum": "13", "verified": "13" },
  "url": "https://github.com/The-Data-is-a-lie/pf1-aura-distributor",
  "manifest": "https://raw.githubusercontent.com/The-Data-is-a-lie/pf1-aura-distributor/main/module.json",
  "download": "https://github.com/The-Data-is-a-lie/pf1-aura-distributor/releases/download/v1.0.0/pf1-aura-distributor.zip",
  "readme": "https://github.com/The-Data-is-a-lie/pf1-aura-distributor/blob/main/README.md",
  "changelog": "https://github.com/The-Data-is-a-lie/pf1-aura-distributor/blob/main/changelog.md",
  "license": "https://github.com/The-Data-is-a-lie/pf1-aura-distributor/blob/main/LICENSE",
  "bugs": "https://github.com/The-Data-is-a-lie/pf1-aura-distributor/issues"
}
```

- **`"socket": true` is load-bearing.** Without it Foundry does not relay `module.<id>` messages —
  exactly the failure the comment at `aura-distributor.js:20-23` describes.
- `compatibility.minimum: "13"` — the primary movement path is the v13 `moveToken` hook (`:846`).
  Do *not* copy `pf1-buff-bundles`' legacy `minimumCoreVersion` / `compatibleCoreVersion` /
  top-level `"system"` fields; removed in v10.
- The `id` is frozen on publish: socket channel, settings namespace, install directory.

---

## The GM broker

The important change is not the acks — it is **shrinking the wire vocabulary from document
operations to intents.** Tracing every caller of `gmExec.request`:

| Action | Crosses the wire? |
|---|---|
| `createItems` / `deleteItems` (`:626`, `:632`, `:804`) | **No** — only reached from `applyPlan` inside `reconcileAll`, entered from GM-gated `onTokenMoved` (`:833`), `auditTick` (`:976`) or the GM-side `scheduleChanged`; and from `rebuildGrantedCopies`, which returns early unless GM (`:790`) |
| `ensureHostCounter` (`:413`) | Yes — a player toggles a host buff |
| `updateHostBuffEligible` (`multi-buff-distributor.js:116`) | Yes — a player saves a schedule |
| `deleteGrantedCopyForActor` (`:144`) | Yes |
| `notifyGM` (`aura-distributor.js:118-127`) | **Dead code, no caller — delete** |

So `createItems`/`deleteItems` leave the protocol. This costs nothing (they are internal GM-side
calls) and deletes the try-locally-*and*-also-socket double execution at `:658-666`, which is the
structural cause of the duplicate-creation bugs that the `!isGM` guard at `:240` and the
`runExclusive` wrapper at `:253` exist to paper over.

**Hand-rolled, ~130 lines, no `socketlib`.** socketlib would become a hard `relationships.requires`
every player must install, adds a `socketlib.ready` load-order dependency, and means the harnesses
must reproduce its registration API instead of the `{emit,on,off}` stub they use today
(`tests/aura-harness.mjs:140`). What's needed is *one* request/response pattern with four actions.

```js
// scripts/gm-broker.js
export function createBroker({ channel, handlers, timeoutMs = 10_000 })
// -> { activate(), deactivate(), request(action, data), servesRequests() }
```

- **Election:** `servesRequests()` is `game.users.activeGM?.isSelf === true` — core's single
  designated GM, so nothing double-executes with three GMs logged in. *Verify this getter exists on
  the target v13 build; fallback is lowest-id active GM, two lines.*
- **Local short-circuit:** on the serving GM, `request()` invokes the handler directly and resolves
  with its return value. One code path, no round trip.
- **Protocol** on `module.pf1-aura-distributor`:
  `{t:"req", rid, action, data, from}` → served only if `servesRequests()`.
  `{t:"res", rid, to, ok, result|error}` → ignored unless `to === game.user.id`.
  `rid = foundry.utils.randomID()`; pending map `rid -> {resolve, reject, timer}`.
- **Failure is reported, not swallowed** — reject on handler throw, on `timeoutMs`, and immediately
  with `NoActiveGM` when no GM is connected. Contrast `:667`, which returns `{ok:true}` even when no
  GM is online and nothing happened. This matters *more* under a permissive model, not less: every
  cross-actor write needs a GM client, so "no GM connected" must be visible rather than silent.
- **No authorization checks.** Every action is open to every client, by design.

```
setSchedule    { hostActorId, buffId, eligibleIds }   -> eligibleIds AS READ BACK by the GM
unschedule     { hostActorId, buffName, actorId }     -> { removed: n }
ensureCounter  { hostActorId, buffId }                -> { counter: boolean }
reconcile      { }                                    -> { ok } after reconcileIdle() drains
```

`setSchedule` returning the GM's **authoritative read-back** is what makes the picker honest:
`multi-buff-distributor.js:127-140` currently verifies persistence only `if (game.user.isGM)`, with
a comment conceding a player's readback "will often see stale data". With an awaited ack the
verification becomes identical for every user and the `isGM` branch disappears.

---

## Backward compatibility

**Flags stay on scope `"world"`. Permanently.** `getFlag("world", "eligibleActors"|"link"|
"counterOf")` is unchanged; `TA_SCOPE` becomes an exported `FLAG_SCOPE = "world"` in `aura-buff.js`
with a comment explaining why. Zero risk on a live world, and disabling the module leaves the old
macros working against the same data. Same call already made in
`pf1-buff-bundles/scripts/buff-bundles.js:19-21`. Migrating would mean walking every `game.actors`
actor *and* every `scene.tokens[].actor` on every scene (the unlinked ActorDelta actors, where the id
collision documented at `:129-133` bites) — a lot of exposure for a rename. `manifest-harness.mjs`
asserts the constant is still `"world"` so a future tidy-up can't silently orphan the world.

**One setting migrates:** `pf1.pf1AuraLeanCopies` → `pf1-aura-distributor.leanCopies`. The old key
sits in the *system's* namespace (`:39`), which is simply wrong. Wrinkle: once the macro stops
running nothing registers that key, so `game.settings.get("pf1", …)` throws rather than returning the
stored value — read the raw persisted record in a `try/catch`. GM-only, in `ready`, guarded by a
`migrationVersion` world setting. Default is `false` (`:49`), so the only observable case is a user
who had it on; worst-case failure is one checkbox to re-tick.

**No buff data is migrated.** The `(TAG)` convention, `Aura Range: N` and `onlyothers` description
syntax all stay exactly as they are — the chip row reads the existing names, so the 42 tagged and 39
ranged buffs are untouched.

**Stale-macro detection.** Two engines at once means duplicated counters and duplicated writes — the
most likely post-conversion incident. In `ready`, GM only, once: warn loudly if
`game.pf1AuraEngineActiveV18` is already truthy, and scan `game.macros` for commands containing
`"AURA DISTRIBUTOR"` / `"pf1AuraEngineActiveV18"`. **Never auto-delete** — they're the user's
documents; the README says to remove them.

**Transitional shim.** Nothing outside this repo references `game.pf1LinkedBuffs` or
`game.pf1AuraEngineActiveV18` (verified by grep across both sibling module repos and
`Foundry_VTT_Pf_1e_Handy_Macros`). The shim keeps the *unconverted picker macro* alive during steps
3–5: set both in step 3, delete both in step 6. Never ships in v1.0.0.

---

## Testing

**Switch from `node:vm` to real `import` + a mock-globals module.** The vm sandbox exists for one
reason — `aura-distributor.js` has top-level side effects (`:41`, `:692`, `:877-887`, `:899`,
`:981`). Step 2 removes every one, at which point the sandbox has nothing left to do and we land on
the property `pf1-conditional-applier/build/verify_specs.mjs:7-9` calls out: the functions under test
are the exact ones Foundry loads. Not vitest — it would add a dependency and a runner to replace ~15
lines of `assert()`, and it models `perf-harness.mjs` badly (a formatted budget report with
advisory-vs-gating rows, not a test suite). Neither sibling module uses a framework.

- **New `tests/mock-foundry.mjs`** — the ~200 lines duplicated between `aura-harness.mjs:23-182` and
  `perf-harness.mjs:43-193`: the `Item`/`ItemCollection`/`Actor`/`Token` doubles, the world builders,
  and `installFoundryMocks({instrumented})` assigning `globalThis.{game,canvas,Hooks,ui,ChatMessage,foundry}`.
- **Import order is the one real trap.** Static `import` hoists, so mocks must be installed before
  the engine loads → dynamic import:
  ```js
  import { installFoundryMocks } from "./mock-foundry.mjs";
  const world = installFoundryMocks();
  const engine = await import("../scripts/reconciler.js");
  ```
- **Clock and `Function` interception survive.** `Date.now` (faked via the sandbox at
  `aura-harness.mjs:111`) and `setInterval` become `globalThis` assignments in the installer.
  `perf-harness.mjs:139`'s compile-counting `Function` wrapper still works — an unqualified
  `Function` inside a module resolves through the global scope chain at call time.
- **One white-box probe becomes a real API.** `perf-harness.mjs:206` reads engine-private state via
  `vm.runInContext("__flipLock.size", ctx)`, which has no ESM equivalent. Make it a shipped feature:
  `api.stats() -> {flipLock, lastPos, hostCount, pendingReconcile}` — exactly what you want in the
  console when a live world feels slow.
- **New `tests/picker-harness.mjs`** — the invariants that motivated this change, using the six real
  world fixtures as cases:
  - a buff with a non-empty `eligibleActors` **always** appears, whatever the chip state or search
  - `counterOf` items never appear; `link` items (received copies) never appear
  - `(COUNTER) Aid Another` **does** appear (regression on the old substring rule)
  - `parseTag` groups Chad's buffs into exactly `CHAD` / `STATS` / `TAD`
  - preselect picks `CHAD` for the Chad token, and picking nothing still lists everything
- **New `tests/manifest-harness.mjs`**, modelled on `verify_specs.mjs:328-345`: every
  `esmodules`/`styles`/`packs` path exists on disk; `manifest.id === MODULE_ID` in `main.js`;
  `socket === true`; `FLAG_SCOPE === "world"`.
- **New coverage the split makes cheap:** unit tests for `aura-buff.js` (range parsing, `onlyothers`,
  the `<p>&nbsp;</p>` collapse at `:71`) and `derive.js` (lean vs full, negation of numeric *and*
  formula changes, the flags **replacement**-not-merge at `:304-310`).
- **Broker tests, entirely new:** a second simulated non-GM client whose `game.socket.emit` is wired
  to the GM instance's handler. Assert a player `setSchedule` resolves with the GM's read-back array;
  a no-active-GM request *rejects* rather than returning `{ok:true}`; a timeout rejects.

`package.json`: `"test": "node tests/aura-harness.mjs && node tests/picker-harness.mjs && node tests/manifest-harness.mjs"`,
`"test:perf": "node tests/perf-harness.mjs"`, `"pack:macros": "node build/pack_macro_pack.js …"`.

---

## Sequencing

Every step ends green (`npm test` + module loads in a test world) and is a safe stopping point.

**1 — Scaffold. Pure move.**
`git mv aura-distributor.js scripts/aura-engine.js`; add `module.json`, `package.json`,
`changelog.md`, `LICENSE`, `.gitignore`; delete `Other/`; move `bundles-harness.mjs` out. The engine
still self-executes at import — same as a macro — so it **works as a module immediately** with every
hack intact. Harnesses need only their `readFileSync` path updated (`aura-harness.mjs:13`,
`perf-harness.mjs:25`).
*Verify:* module listed in Manage Modules, banner logs on world load, picker macro still opens and
saves. Both harnesses green.

**2 — Lifecycle. Behaviour change + test-infra switch.**
Split `main.js` from `reconciler.js`; wrap side effects in `Hooks.once`. **Delete** the `Hooks.off`
loop (`:868-895`), the settings guard (`:41`), the load-time `startAudit()` (`:981`) and position
seeding (`:898-899`, now `canvasReady`-driven). Add `activate()`/`deactivate()`. Switch harnesses
from `vm` to `installFoundryMocks()` + dynamic import — this is the step that makes it possible.
*Verify:* F5 no longer double-registers; settings toggle still triggers a rebuild.

**3 — Own namespaces. Behaviour change, mechanical.**
Socket → `module.pf1-aura-distributor` (delete `SOCKET`/`SOCKET_NS`, `:19-25`); settings → module id
+ the one-shot setting migration; API → `game.modules.get(ID).api`, with the transitional shim;
delete dead `notifyGM`.
*Verify:* **with a player client connected**, a player-side host-buff toggle still reaches the GM.
This is the step that proves the channel is relayed — if `"socket": true` is missing it fails here
and nowhere else.

**4 — Pure extraction. No behaviour change.**
Extract `aura-buff.js` and `derive.js`; add their unit tests. Reviewable as "moved code, changed no
logic" — resist tidying.
*Verify:* harnesses green with **identical** perf budget numbers. A changed count means the
extraction wasn't pure.

**5 — GM broker. The risky one; three commits.**
- *5a* — `gm-broker.js` with today's fire-and-forget semantics but proper channel, `activeGM`
  election, intent-level actions only. Delete the double-execution (`:658-666`),
  `createItems`/`deleteItems` from the wire, and the redundant `!isGM` guard at `:240`.
- *5b* — awaited acks, correlation ids, timeouts, error propagation, `NoActiveGM`.
- *5c* — wire the picker's save path to the read-back ack; delete the `isGM`-only verification
  branch (`multi-buff-distributor.js:130-140`).
*Verify:* broker harness scenarios, plus a live two-client test — a player saves a schedule and sees
a real success or a real error, never a false success.

**6 — Picker into the module. Move only.**
`scripts/picker.js` with the `Dialog` body verbatim; `<style>` (`:191-215`) → `styles/picker.css`,
every rule prefixed `.pf1-aura-picker` (it currently leaks unscoped selectors like bare
`select {width:100%}` into every Foundry window). Delete the engine-precondition check (`:12-15`) and
the step-3 shim globals. Add the stale-macro warning. Delete `multi-buff-distributor.js`.
**No list-logic changes in this step** — it must be reviewable as a move.
*Verify:* picker behaves exactly as before, from a hotbar macro.

**7 — Entry points.**
Token HUD, sheet header (both `renderActorSheet` and `renderActorSheetV2`), keybinding, and the
compendium macro (`build/pack_macro_pack.js` + `classic-level` devDependency). World setting for
sheet-button placement with `rerenderActorSheets` as `onChange`.
*Verify:* all four surfaces open the picker on the right host; sheet button appears only on owned
actors; multi-token actors get the chooser.

**8 — Tag chips. The behaviour change to the buff list.**
`groupBuffsForPicker` in `aura-buff.js`; chip row markup; `renderTogglePane` renders sections;
`:54-57` filter → grouping; `:58-61` bail → empty state; exclusions switch to the `counterOf` and
`link` flags. `buffNameMatchesTokenName` kept verbatim, demoted to preselect.
*Verify:* `picker-harness.mjs` green — especially that all six live schedules in the development
world are now reachable, up from two.

**9 — Live-schedules overview.**
`overview.js` with `liveSchedules()` (reusing `allActors()` and the `cleanupOrphans` walk) and a
revoke button routed through the broker's `unschedule`. GM-only.
*Verify:* the panel lists all six schedules; revoke removes the granted copies.

**10 — Release.**
Retarget `Data/modules/release.ps1`; tag `v1.0.0`.

`README.md` needs rewriting, and note it is currently *wrong* in a way that matters: it documents
the buff rule as "its name carries a tag in parentheses **and matches the host token's name**",
which step 8 replaces with the chip row. It also describes the two-macro "run the engine once per
session" workflow that steps 1-3 delete. Rewrite it around: manifest-URL install, the four entry
points, the `(TAG)` / `Aura Range: N` / `onlyothers` authoring syntax, the API table, the overview
panel, and "delete your old macros".

---

## Explicitly out of scope

The `Aura Range: N` and `onlyothers` description syntax and the `(TAG)` naming convention stay
exactly as they are. Moving them to real item flags is the correct long-term design but is the one
change here that can't be undone by disabling the module, and it solves a robustness problem that
hasn't bitten — what has bitten is buffs going invisible, which steps 8 and 9 fix outright.
Confining the parsing behind `aura-buff.js` is what makes that a later one-file project.

## Open items

- Confirm `game.users.activeGM` exists on the target v13 build (fallback: lowest-id active GM).
- Repo rename `Multi-Buff-Distributer-Macro` → `pf1-aura-distributor` breaks the existing clone URL.
  Do it before the first release, not after.
- The module folder must sit at `Data/modules/pf1-aura-distributor/`. Recommend moving the repo there
  (matching both siblings) rather than a directory junction.
- If anyone has the picker macro on their hotbar it keeps working through step 5 via the shim and
  hard-stops at step 6. Loud and immediate, which is the right failure — but tell them in advance.
- Uncommitted work exists on `fix/buff-duplication-and-onlyothers` (`aura-distributor.js`,
  `multi-buff-distributor.js`, `tests/aura-harness.mjs`, plus untracked `perf-harness.mjs` and
  `bundles-harness.mjs`). Commit or stash before step 1, since it opens with `git mv`.
