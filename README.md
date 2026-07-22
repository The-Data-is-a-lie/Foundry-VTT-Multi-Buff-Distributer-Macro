# Foundry VTT — Multi-Buff Distributor (PF1e Aura Engine)

Turn a character's buffs into **auras** that automatically copy themselves onto nearby allies in [Foundry VTT](https://foundryvtt.com/)'s [Pathfinder 1e](https://gitlab.com/foundryvtt_pathfinder1e/foundryvtt-pathfinder1e) (`pf1`) system.

Flip a "Bless" or "Haste" buff **on** on the host, and every scheduled ally within range gets their own live copy of it. Move out of range (or turn the host buff off), and the copy is removed. No manual bookkeeping, no forgetting who has what.

This is built from **two script macros that work together:**

| File | Role |
|------|------|
| [`aura-distributor.js`](aura-distributor.js) | **The engine.** Watches host buffs and token movement, and adds/removes linked buff copies on recipients. Run once per session. |
| [`multi-buff-distributor.js`](multi-buff-distributor.js) | **The picker UI.** A dialog for choosing *which* actors each of a host's buffs should be distributed to. |

---

## How it works

1. **Host buffs are auras.** A buff on the host actor becomes distributable when:
   - its **name carries a tag** in parentheses, e.g. `Bless (BLESS)` or `Inspire (INSP)`, and matches the host token's name, and
   - (for ranged auras) its **description contains an `Aura Range: N` line** — e.g. `Aura Range: 30` for a 30-ft aura. Range `0` / no line = no distance limit.
2. **You schedule recipients** with the picker: pick a host token, tick which actors are eligible for each of its buffs, Save.
3. **The engine reconciles automatically.** When the host buff is active, every scheduled, in-range recipient gets a linked copy created on their token. When the host buff turns off, a recipient becomes ineligible, or a token walks out of range, the copy is pruned. Edge hysteresis + debouncing keep buffs from flickering when a token hovers right at the aura boundary.
4. **`onlyOthers` support.** Buffs meant to benefit *allies but not the caster* are handled with an automatically-managed "counter" buff that negates the host's own copy.

Because Foundry only lets the **GM** mutate other actors' items, the engine routes all writes through a GM client over the system socket — so players can run the picker and the changes still apply.

---

## Setup

Both files are **Script** macros:

1. Copy the contents of a file into a new macro (**Type → Script**) on your Foundry hotbar or macro directory.
2. **Run [`aura-distributor.js`](aura-distributor.js) first**, once per session, on any client that should react to movement (at minimum the GM). Re-running is safe — it cleanly replaces its own hooks. It announces `AURA DISTRIBUTOR … active` in the console when live.
3. Prepare your host buffs:
   - Name them with a parenthesised tag that matches the host token, e.g. a token named *Cleric* with a buff `Bless (BLESS)`.
   - Add `Aura Range: N` to the buff description for ranged auras.
   - Avoid the word "counter" in host-buff names (reserved for the engine's internal negation buffs).
4. Select **exactly one** host token and run [`multi-buff-distributor.js`](multi-buff-distributor.js) to open the picker.

> ⚠️ The picker checks that the engine is running and will warn *"Run AURA DISTRIBUTOR first"* if it isn't.

---

## Using the picker

The picker dialog (resizable; it remembers its size/position) lets you:

- **Search all actors** by name, browse **actors on the current scene**, or **target** tokens on the canvas (targets are auto-added to the selection).
- Build a **selection**, then per host buff tick a checkbox to schedule/unschedule that buff for everyone selected. The checkbox shows **on / off / partial (indeterminate)** across the selection.
- See each buff's live status — **HOST ON/OFF** and its range — at a glance.
- **Save** (writes the schedule to each buff's `eligibleActors` flag and immediately reconciles) or **Save and Close**.

Schedules are stored on the host buffs themselves, so they persist across sessions.

---

## Repo layout

```
aura-distributor.js          # the aura engine (run first)
multi-buff-distributor.js    # the recipient-picker UI
Other/                       # earlier V2 variants of both scripts, kept for reference
tests/                       # headless Node regression harnesses
  aura-harness.mjs           #   drives the real engine against mocked Foundry globals
```

### Tests

The engine has a headless regression harness that loads the **real** macro source into a `vm` sandbox with mocked Foundry globals and asserts on the add/remove behaviour (duplicate prevention, `onlyOthers`, etc.):

```bash
node tests/aura-harness.mjs
```

---

## Requirements & notes

- **System:** Pathfinder 1e (`pf1`) for Foundry VTT. Uses PF1 buff items and the system socket.
- A **GM client must be connected** for item writes to apply (players' changes are relayed to the GM).
- Works with **linked and unlinked** tokens — granted copies are written to the correct (synthetic) actor per token.
- Version markers in the code (`AURA DISTRIBUTOR v18.x`, `MULT-BUFF PICKER v27`) must stay compatible; the picker guards against a mismatched engine.

## Related

- **[PF1e Handy Macros](https://github.com/The-Data-is-a-lie/Foundry_VTT_Pf_1e_Handy_Macros)** — token resizing, size-based buffs, blast templates, buff bundles, and other companion macros for the same table.

---

*Personal-use macros, shared as-is. No warranty — read before you run them on a live game.*
