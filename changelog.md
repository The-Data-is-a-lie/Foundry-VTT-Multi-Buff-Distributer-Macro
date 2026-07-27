# Changelog

Entries are grouped under **Added**, **Changed** and **Fixed**. Each released version's section is
what appears on that version's GitHub release page and behind Foundry's release-notes link, so write
entries for the person using the module, not for the diff.

## Unreleased

### Added

- Packaged as a Foundry module (`pf1-aura-distributor`) instead of two script macros pasted into a
  world by hand. It auto-loads for every client and updates through a manifest URL.

### Changed

- The engine now lives at `scripts/reconciler.js` inside the module, with `scripts/main.js`
  owning the lifecycle.
- Reloading the client (F5) no longer risks double-registered hooks or a duplicate settings key.
  Both were re-run hazards specific to a macro; a module loads once and activates once.

- Cross-client messages now travel on the module's own socket channel instead of borrowing the
  PF1 system's and namespacing the payload inside it.
- The "lean buff copies" setting moved from the system's namespace to the module's. Your existing
  choice is carried over automatically the first time a GM loads the world.

### Added

- `api.stats()` reports the engine's live session state — debounce and position map sizes, host
  count, whether a reconcile is queued and whether the audit loop is running.
- A public API on `game.modules.get("pf1-aura-distributor").api`.
- Four ways to open the picker: an **Auras** button on the token HUD, one in the actor sheet's
  title bar (behind a world setting, on by default), a keybinding that ships with no default key,
  and a **Distribute Aura Buffs** macro in the module's own compendium.
- **Live schedules** panel, GM-only, from the module's settings or `api.openOverview()`. Every
  distribution in the world on one screen — host, buff, range, who is scheduled, how many copies
  are actually out there — with a revoke button per row. This is the guarantee that nothing can
  be distributed without being visible somewhere.
- **Tag chips** in the picker. Buffs are grouped by their `(TAG)`, with the tag matching the host
  token preselected — so the default view is what you are used to, and every other tag on the
  actor is one click away instead of unreachable. A search box filters by buff name.

### Fixed

- **A buff you have scheduled can no longer be invisible in the picker.** The buff list used to
  require all three of: a `(TAG)` in the name, a name resembling the host token's name, and no
  occurrence of the word "counter". In the live development world that hid four of the six live
  schedules — including one distributed to eight characters, hidden purely because "counter"
  appeared in its name, with no way to revoke it. Anything with recipients is now listed in a
  **SCHEDULED** section that ignores the tag chips and the search box entirely.
- Saving a schedule as a **player** now reports a real success or a real failure. It previously
  always claimed success — the check that verified the save had actually persisted only ran for
  GMs, and with no GM connected nothing happened at all while the picker still said "Save
  complete."
- With more than one GM logged in, a player's request is now performed by exactly one of them
  instead of by every GM at once.

### Removed

- Both script macros. The engine and the picker are part of the module now — delete your old
  `AURA DISTRIBUTOR` and `MULT-BUFF PICKER` macros. A GM is warned on load if any are still
  present; nothing is ever deleted for you.
- The `notifyGM` socket action. It had no caller.

### Fixed (styling)

- The picker's stylesheet no longer leaks. Its rules were an inline `<style>` block including a
  bare `select { width: 100% }`, which applied to every `<select>` in every Foundry window for
  the rest of the session once the dialog had been opened.

### Removed

- `Other/` — the stale `V2_*` copies of both scripts. They used different flag keys and were never
  the shipping version.
