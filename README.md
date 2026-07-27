# PF1 Buff Distributor

A [Foundry VTT](https://foundryvtt.com/) module for [Pathfinder 1e](https://gitlab.com/foundryvtt_pathfinder1e/foundryvtt-pathfinder1e) (`pf1`) that turns a character's buffs into **auras**.

Mark a buff with an aura range, choose who it applies to, and every scheduled character within range gets their own live copy of it. Walk out of range, or switch the host buff off, and the copy is taken back. No bookkeeping, and no one at the table wondering whether they still have Bless.

Anyone can put a buff on anyone. There are no ownership checks: a player scheduling a buff onto another character is the normal case, and the module routes the write through a connected GM to make it happen.

---

## Install

Foundry → **Add-on Modules** → **Install Module** → paste this manifest URL:

```
https://raw.githubusercontent.com/The-Data-is-a-lie/pf1-buff-distributor/main/module.json
```

Then enable it in your world. Every client gets it automatically — there is nothing to paste and nothing to run at the start of a session.

> **Upgrading from the macros?** Delete your old `AURA DISTRIBUTOR` and `MULT-BUFF PICKER` script macros. Running the old engine alongside the module duplicates every counter and every write. The module warns a GM on load if it finds either still present, but it never deletes anything for you. Your existing buffs, tags, `Aura Range:` lines and schedules all keep working untouched — no data migration.

---

## Authoring a buff

The syntax is a naming and description convention, exactly as it was before.

| What | Where | Means |
|---|---|---|
| `(TAG)` in the name | `(CHAD) Bless`, or `Bless (BLESS)` | Groups the buff under a tag chip in the picker. Both positions work. |
| `Aura Range: N` | anywhere in the description | The aura reaches `N` feet. |
| no `Aura Range:` line, or `Aura Range: 0` | — | No distance limit: everyone scheduled gets it, anywhere on the scene. |
| `onlyothers` | anywhere in the name or description | Everyone scheduled gets the buff **except** the host, who gets an automatically-managed *(Host Counter)* buff that cancels it out on their own sheet. |

Nothing here is required. A buff with no tag and no range line is still perfectly distributable — the tag only decides which chip it sits under.

---

## Distributing

Open the picker on the host token, four ways:

| Surface | Which token hosts the aura |
|---|---|
| **Auras** button on the token HUD | the one you clicked |
| **Auras** button in the actor sheet's title bar | the actor's token on the scene; if it has several, you are asked which |
| Keybinding | the selected token. Ships with **no default key** — assign one under *Configure Controls* |
| **Distribute Aura Buffs** macro | in the module's compendium, shared with players. Drag it to the hotbar once |

In the picker: build a selection of recipients (search all actors, click them on the scene list, or just target them on the canvas — targets are added automatically), then tick a buff to schedule it for everyone selected. The checkbox shows **on**, **off** or **partial** across the selection. **Save** writes the schedule and reconciles immediately.

The buff list is grouped by tag, with the chip matching the host token switched on by default. Click other chips to reach the rest, or type in the filter box.

**Anything with recipients is always listed, in a `SCHEDULED` section at the top, regardless of chips or search.** The picker is the only per-host way to revoke a distribution, so it must never be able to hide one.

---

## Seeing everything at once

**Configure Settings → Module Settings → PF1 Buff Distributor → Show live schedules** (GM only) lists every distribution in the world:

```
HOST            BUFF                    RANGE   SCHEDULED   LIVE
 Chad           (CHAD) Buff #3            5 ft           2      2   ✕
 Pascal Warner  (COUNTER) Aid Another        —           8      8   ✕
6 schedules • 18 granted copies live
```

`SCHEDULED` is how many characters the buff is set to reach; `LIVE` is how many are actually holding a copy right now — a gap between them usually means the rest are out of range or the host buff is off. `✕` revokes the row: the schedule is cleared and the copies it handed out are removed.

---

## How it works

A **host buff** is any buff with a non-empty schedule. Once per change — a token moves, a buff is toggled, a schedule is saved — the engine takes one snapshot of the scene, works out the exact set of copies that should exist, and writes the difference in one batched operation per character.

- **Edge hysteresis and per-pair debouncing.** A copy is granted at `range` but only removed past `range + 5 ft`, and the same buff cannot flip on and off faster than 600 ms. A token hovering exactly on the aura boundary does not strobe.
- **A coalesced queue.** Switching on 100 buffs in one tick is one pass and one write per recipient, not 100 passes and 2,900 writes.
- **A GM-side audit backstop**, every 700 ms, gated on a cheap fingerprint so a settled scene costs nothing, with an unconditional full sweep every 30 s in case a hook was ever missed.
- **Orphan cleanup** for copies stranded on characters who left the scene — `api.cleanupOrphans({ dryRun: true })` to look first.

Cross-character writes go through a designated GM over the module's own socket channel. With several GMs logged in, exactly one of them performs each write. **A GM must be connected**: if none is, you are told so rather than being shown a success that did not happen.

---

## Settings

| Setting | Default | Effect |
|---|---|---|
| **Lean buff copies** | off | Replaces the copied description on a granted buff with *"Granted by &lt;host&gt;"*. Cuts what crosses the socket by roughly 60% and tells the recipient where the buff came from. Existing copies are rebuilt when you change it. |
| **Button in the sheet header** | on | Whether the **Auras** button appears in the actor sheet's title bar. |
| **Show live schedules** | — | Opens the overview panel. GM only. |

---

## API

`game.modules.get("pf1-buff-distributor").api`

| Member | Does |
|---|---|
| `openPicker(token?)` | Open the picker. Defaults to the selected token. |
| `openOverview()` | Open the live-schedules panel (GM). |
| `liveSchedules()` | `{ schedules, grantedCopies }` — the data behind that panel. |
| `scheduleChanged()` | Ask a GM client to run a reconcile pass. |
| `force()` | Unconditional full pass, ignoring the change fingerprint. |
| `cleanupOrphans({ dryRun })` | Sweep granted copies off characters the reconciler never visits. |
| `rebuildGrantedCopies()` | Drop and re-grant every copy, e.g. after changing the lean setting. |
| `getLeanCopies()` / `setLeanCopies(bool)` | Read/write the lean-copies setting. |
| `stats()` | Live session state — debounce and position map sizes, host count, whether a pass is queued, whether this client serves broker requests. Start here if a session starts to feel slow. |
| `getAuraRange(item)` / `isItemActive(item)` | Read a buff's control data. |
| `activate()` / `deactivate()` | Stop and restart the engine without disabling the module. |

---

## Repo layout

```
module.json          the manifest
scripts/
  main.js            lifecycle, settings, API, the four entry points
  reconciler.js      snapshot -> plan -> apply, the queue, the audit loop, sweeps
  aura-buff.js       how control data is encoded on a buff: the description syntax,
                     the flags, the tags. Pure — no game, no canvas
  derive.js          host buff -> granted copy / host counter. Pure
  gm-broker.js       request/response over module.pf1-buff-distributor
  picker.js          the recipient dialog
  overview.js        the live-schedules panel
styles/picker.css    scoped under .pf1-buff-picker / .pf1-buff-overview
packs/macros/        the compendium macro (generated: npm run pack:macros)
build/               the macro packer and its source document
tests/               headless Node harnesses — see below
release.ps1          cut and publish a version
```

### Tests

No framework and no bundler. The harnesses install Foundry doubles as globals and then `import()` the real module files — the same ones Foundry loads.

```bash
npm test          # unit + broker + picker + engine + manifest
npm run test:perf # cost budgets, reported and gated
```

| Harness | Asserts |
|---|---|
| `unit-harness.mjs` | `aura-buff.js` and `derive.js`, with no Foundry globals installed at all |
| `broker-harness.mjs` | two simulated clients over a shared socket bus: acks, timeouts, no-GM, single-server election |
| `picker-harness.mjs` | the list invariants — a scheduled buff is always shown; exclusion is by flag, never by name |
| `aura-harness.mjs` | the engine end to end: duplication, `onlyothers`, range, hysteresis, unlinked tokens, orphans, lifecycle, migration, the overview |
| `manifest-harness.mjs` | `module.json` against what is on disk and in the code |
| `perf-harness.mjs` | 30 tokens × 100 buffs: writes, distance measurements, formula compiles, and that an idle tick's cost does **not** grow with the number of live buffs |

---

## Requirements

- **System:** Pathfinder 1e (`pf1`), Foundry v13 or later.
- A **GM client must be connected** for cross-character writes to apply.
- Works with **linked and unlinked** tokens — copies are written to the correct synthetic actor per token.

## Related

- **[PF1 Conditional Applier](https://github.com/The-Data-is-a-lie/pf1-conditional-applier)** — wires curated conditionals onto a character's weapons.
- **[PF1 Buff Bundles](https://github.com/The-Data-is-a-lie/pf1-buff-bundles)** — linked buff groups on the Buffs tab.

---

*Personal-use module, shared as-is. No warranty — read it before you run it on a live game.*
