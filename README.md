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

---

## How to use

Three steps, and only the first is unfamiliar:

1. **Write the buff on the host** — a `(TAG)` in the name, an `Aura Range:` line in the description.
2. **Schedule who gets it** — open the picker on the host's token and tick that buff for the characters you choose. This is remembered; you only do it once.
3. **Switch the buff on.** Everyone scheduled and in range gets their own copy, and it is taken back when you switch it off or they walk away.

### A buff, written properly

Pascal has a 10-ft aura that helps the people around him but not himself:

```
NAME          (PASCAL) Aid Another

DESCRIPTION   Aura Range: 10
              onlyothers

              Pascal steadies an ally's guard.        ← ordinary text is fine

CHANGES       formula                    target             type
              2                          AC                 dodge
              @abilities.wis.mod         Max HP             untyped
```

Reading that back:

- **`(PASCAL)`** is the tag. It groups the buff under a chip in the picker and nothing more — put it at either end, `(PASCAL) Aid Another` or `Aid Another (PASCAL)`.
- **`Aura Range: 10`** makes it reach 10 feet. It can sit anywhere in the description, on its own line, alongside whatever else you have written there. The **colon is required**; a trailing `;` is not, though it is harmless — write `Aura Range: 10` or `Aura Range: 10;` as you prefer, and `Aura Range: 10; onlyothers` on one line works too. Neither the semicolon nor the line break is a terminator: the number simply ends where the digits do.
- **`onlyothers`** gives everyone the buff *except* Pascal, who gets an automatically-managed *(Host Counter)* buff cancelling it on his own sheet. Leave it out and the host benefits too.
- **`@abilities.wis.mod`** is resolved against **Pascal** before the copy is handed over — see [Formulas](#formulas) below.

With Pascal at Wis 18, an ally 10 ft away who is scheduled for this buff receives their own copy reading:

```
(PASCAL) Aid Another        +2 AC (dodge)  •  +4 Max HP
```

`+4`, not the ally's own Wisdom modifier. Walk out of range and the copy disappears; walk back and it returns.

### The syntax, in full

| What | Where | Means |
|---|---|---|
| `(TAG)` in the name | `(CHAD) Bless`, or `Bless (BLESS)` | Groups the buff under a tag chip in the picker. Both positions work. |
| `Aura Range: N` | anywhere in the description | The aura reaches `N` feet. The colon is required; a trailing `;` is optional. |
| no `Aura Range:` line, or `Aura Range: 0` | — | No distance limit: everyone scheduled gets it, anywhere on the scene. |
| `onlyothers` | anywhere in the name or description | Everyone scheduled gets the buff **except** the host, who gets an automatically-managed *(Host Counter)* buff that cancels it out on their own sheet. |

Nothing here is required. A buff with no tag and no range line is still perfectly distributable — the tag only decides which chip it sits under, and no range line means it reaches everyone scheduled, anywhere on the scene.

### Formulas

A granted copy carries the **host's** numbers, not the recipient's. `@abilities.wis.mod + @attributes.bab.total` on a Wis-18, BAB-+5 cleric arrives on every ally as `9`, whatever their own Wisdom and BAB are.

The copy is made by **substituting the host's values into the formula**, not by computing a final number — PF1 evaluates the change on the recipient's sheet either way, so all that matters is that the host is no longer referenced. That means anything PF1 can evaluate works:

| You write | The ally receives |
|---|---|
| `@abilities.wis.mod + @attributes.bab.total` | `9` |
| `floor(@classes.cleric.level / 2)` | `3` |
| `1d6 + @abilities.wis.mod` | `1d6 + 4` — still rolls, but the +4 is *yours* |
| `@item.level` | resolved from the buff itself |

Both a change's `formula` and its `value` are resolved, against the same roll data PF1 uses for a change — the item's, which includes everything the actor's has plus `@item`.

Resolution is **per reference**, not per formula. `@abilities.wis.mod + @attributes.hd.total` in one change becomes `4 + 7`; if one of those two paths is a typo, the other is still baked in — a single bad reference cannot drag the rest of the formula back onto the recipient.

**A path that cannot be resolved is left exactly as written**, rather than silently zeroed. That leftover is the one thing that still follows whoever holds the copy, so the picker marks the buff `⚠ 1 reference will use the recipient's stats` and the live schedules panel flags the row. Hover either to see which path it is, and the nearest real one — `@abilties.wis.mod — did you mean @abilities.wis.mod ?`. In practice it is a typo, or a path from a module that is no longer installed.

Values are worked out **when the copy is created**. If the host's Wisdom changes afterwards, existing copies keep the old number until they are re-granted. Toggling the buff off and back on on the host's sheet does exactly that for one buff; `api.rebuildGrantedCopies()` does it for every copy in the world at once.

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

### Bundles

If [pf1-buff-bundles](https://github.com/The-Data-is-a-lie/pf1-buff-bundles) is also installed, the host's bundles appear in a **BUNDLES** section at the top of the list. Ticking one schedules **every buff in it** for the selected recipients, in a single save.

```
BUNDLES                                        members also listed below
 ☑ (CHAD) Pre-Combat    3 buffs • 5 ft, 30 ft • ⚠ 1 with no range (scene-wide)
```

- **Each member keeps its own `Aura Range:`.** A bundle is a way to pick several buffs at once, not a range of its own — so the row lists the distinct ranges rather than inventing a single number, and calls out any member with no range line, because that one reaches the whole scene.
- **Members are still listed individually below.** A buff you can only reach through a bundle row is a buff that can be hidden, so the duplication is deliberate.
- **The bundle stores nothing.** The schedule lives on the member buffs, exactly as if you had ticked them one at a time. Add a buff to a bundle later and the row shows **partial** until you click it again — it is never written for you.
- Bundles are tagged from their own name and use the same chips as buffs. Nothing here is required: with the bundles module absent, the section simply does not appear, and this module never edits a bundle.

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

A bundle whose members are **all** distributed to **the same** characters appears as one row, and its `✕` revokes the whole thing. If the members have drifted apart — one scheduled to somebody extra, or one never distributed — they stay as separate rows labelled with the bundle's name, since a single button there would revoke a schedule the bundle never made.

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
  roll-eval.js       substituting the host's values into a formula, via PF1's own roll data
  gm-broker.js       request/response over module.pf1-buff-distributor
  schedule-staging.js  staged-vs-on-disk arithmetic: what a save actually writes. Pure
  schedule-writes.js   the one write sequence — set, verify the read-back, remove, reconcile
  bundles.js         reading pf1-buff-bundles' actor flag. Pure, and optional at runtime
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
| `formula-harness.mjs` | `@path` substitution: math functions, dice kept, `@item.*`, that the warning agrees with what was baked, and that nothing but Math is reachable |
| `staging-harness.mjs` | what a save writes: only changed buffs, and a bundle moving as one unit |
| `bundles-harness.mjs` | reading the bundles flag when it is absent, stale or corrupt, and when a bundle may be shown as a single row |
| `schedule-writes-harness.mjs` | the write sequence against a fake transport: a throwing GM, a read-back that does not match, a partly-failed batch |
| `broker-harness.mjs` | two simulated clients over a shared socket bus: acks, timeouts, no-GM, single-server election |
| `picker-harness.mjs` | the list invariants — a scheduled buff is always shown; exclusion is by flag, never by name |
| `aura-harness.mjs` | the engine end to end: duplication, `onlyothers`, range, hysteresis, unlinked tokens, orphans, lifecycle, migration, the overview |
| `manifest-harness.mjs` | `module.json` against what is on disk and in the code, and that every file under `scripts/` actually imports |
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
