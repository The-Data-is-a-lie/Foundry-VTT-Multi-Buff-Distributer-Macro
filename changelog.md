# Changelog

Entries are grouped under **Added**, **Changed** and **Fixed**. Each released version's section is
what appears on that version's GitHub release page and behind Foundry's release-notes link, so write
entries for the person using the module, not for the diff.

## Unreleased

## Version 1.0.0 (2026-07-29)

### Added

- Packaged as a Foundry module (`pf1-buff-distributor`) instead of two script macros pasted into a
  world by hand. It auto-loads for every client and updates through a manifest URL.
- Four ways to open the picker: an **Auras** button on the token HUD, one in the actor sheet's
  title bar (behind a world setting, on by default), a keybinding that ships with no default key,
  and a **Distribute Aura Buffs** macro in the module's own compendium, shared with players.
- **Tag chips** in the picker. Buffs are grouped by their `(TAG)`, with the tag matching the host
  token preselected — so the default view is what you are used to, and every other tag on the
  actor is one click away instead of unreachable. A search box filters the list by buff name.
- **Live schedules** panel, GM-only, from the module's settings or `api.openOverview()`. Every
  distribution in the world on one screen — host, buff, range, who is scheduled, and how many
  copies are actually out there — with a revoke button per row. This is the backstop that makes
  "nothing can be distributed without being visible somewhere" true rather than merely intended.
- **Buff bundles can be distributed as a unit.** If you also run *pf1-buff-bundles*, the picker
  grows a **BUNDLES** section: tick one row and every buff in that bundle goes to the characters
  you selected. Each member keeps its own `Aura Range:` — a bundle of a 5 ft aura, a 30 ft aura and
  an unranged buff behaves exactly as those three buffs always did, and the row says so
  (`3 buffs • 5 ft, 30 ft • ⚠ 1 with no range (scene-wide)`). Members are still listed
  individually below, so nothing can hide inside a bundle. Bundles you have not created, and the
  case where the bundles module is not installed at all, simply show nothing — no dependency, and
  this module never changes what is in a bundle.
- In the **live schedules** panel, a bundle that is fully distributed to one set of characters
  appears as a single row you can revoke in one click. If its members have drifted apart — one of
  them scheduled to somebody extra, or a member never distributed — they stay as separate rows
  under the bundle's name, because a single ✕ there would revoke a schedule the bundle never made.
- **A warning when a formula cannot be resolved.** If a change still references an `@path` this
  host has no value for — a typo, or a path from a module that is no longer installed — the buff's
  row in the picker says `⚠ 1 reference will use the recipient's stats`, and the live schedules
  panel flags the row. Hover either to see exactly which path it is, which change it sits on, and
  the nearest path that does exist: `mhp.formula: @abilties.wis.mod — did you mean
  @abilities.wis.mod ?`. It never blocks a save; it just stops that being the one failure you
  cannot see.
- A public API on `game.modules.get("pf1-buff-distributor").api`, including `stats()`, which
  reports the engine's live session state: debounce and position map sizes, host count, whether a
  reconcile is queued, and whether this client is the one serving cross-character writes. Start
  there if a session begins to feel slow.

### Fixed

- **`Aura Range:` no longer reads across a paragraph break.** The description was flattened by
  deleting its HTML tags outright, which fused neighbouring paragraphs into one string — so a buff
  written

      Aura Range: 10
      5 rounds.

  was read as `Aura Range: 105` and got a **105 ft** aura. Anything whose next line began with a
  digit was affected: a duration, a count, a die size. It failed in the direction that hides itself,
  since the aura only ever came out bigger, so the buff still reached everyone it was meant to and
  simply reached further, with nothing to notice. Writing a trailing `;` happened to prevent it,
  which is why the semicolon looked like it was required — it never was, and now it genuinely is
  optional. **If any of your auras were reaching further than their `Aura Range:` line says, they
  will now reach the distance you wrote.** The same fusing could switch `onlyothers` on for a buff
  with an `only` block followed by an `others` block; that is fixed too.
- **A trailing `;` no longer rides along onto the copies you hand out.** `Aura Range: 10;` was
  stripped only as far as the digits, leaving a stray `;` — and, for the one-line
  `Aura Range: 10; onlyothers` form, a lone `;` paragraph at the top of every recipient's
  description. Both directives now take an optional semicolon with them. Existing buffs need no
  re-authoring; copies re-granted after this update come out clean.
- **A buff you have scheduled can no longer be invisible in the picker.** The buff list used to
  require all three of: a `(TAG)` in the name, a name resembling the host token's name, and no
  occurrence of the word "counter". In the live development world that hid four of the six live
  schedules — including one distributed to eight characters, hidden purely because "counter"
  appeared in its name, with no way to revoke it. Anything with recipients is now listed in a
  **SCHEDULED** section that ignores the tag chips and the search box entirely.
- **`@`-formulas now resolve against the host for real.** A granted copy is meant to carry the
  host's numbers, and simple cases like `@abilities.wis.mod` always did. Anything more than that
  did not, and failed in the worst possible way — the copy kept the `@path`, so PF1 computed it
  from the **recipient's** stats and put a plausible wrong number on their sheet. Affected:
  anything using `floor`, `ceil`, `min`, `max` and friends; anything mixing a die with a stat
  (`1d6 + @abilities.wis.mod`); every path PF1 exposes to a roll but not on the raw actor
  (`@classes.cleric.level`, `@attributes.hd.total`, `@level`); and `@item.*`, which needs the
  buff's own roll data. All of them now work.
  A formula is no longer required to reduce to a bare number — the host's values are substituted
  in and the rest is left for PF1 to evaluate as it always would, so `1d6 + @abilities.wis.mod`
  reaches the ally as `1d6 + 4` and still rolls.
  **Copies already handed out keep their old numbers until re-granted:** run
  `game.modules.get("pf1-buff-distributor").api.rebuildGrantedCopies()` when your table is ready
  for the change, since it updates live sheets.
- A change stored in a buff's **`value`** field is now resolved too. Only `formula` ever was, so an
  `@path` written in `value` has always been computed against the recipient.
- **One bad `@path` no longer drags a whole formula onto the recipient.** Substitution was
  all-or-nothing per change: the host's values were filled in, and then the entire result was
  discarded if any single reference had failed to resolve. So a change written
  `@abilties.wis.mod + @attributes.hd.total + @skills.per.mod` — with one letter missing from
  `abilities` — reached the ally completely unresolved, and PF1 computed **all three** terms from
  *their* HD and *their* Perception. The number looked entirely reasonable on the sheet, and the
  only way to catch it was to compare two character sheets by hand. Each reference is now resolved
  on its own: everything the host can supply is baked in, and only the genuinely unresolvable path
  is left standing (still never zeroed) — and now named, with a suggested spelling, in the picker
  and the live schedules panel.
- **Revoking from the live schedules panel now verifies the write**, the same way saving from the
  picker has. It used to report `Revoked "X" from N character(s)` whenever nothing threw — so a
  schedule that failed to clear (the buff renamed or deleted since the panel was opened, or another
  client writing the same buff at the same moment) was announced as revoked while it was still
  live. The panel now says what actually happened and stays open so you can try again.
- Saving a schedule as a **player** now reports a real success or a real failure. It previously
  always claimed success — the check that the save had actually persisted only ran for GMs, and
  with no GM connected nothing happened at all while the picker still said "Save complete."
- With more than one GM logged in, a player's request is now performed by exactly one of them
  rather than by every GM at once.
- The picker's stylesheet no longer leaks. Its rules were an inline `<style>` block including a
  bare `select { width: 100% }`, which applied to every `<select>` in every Foundry window for the
  rest of the session once the dialog had been opened.
- Reloading the client (F5) no longer risks double-registered hooks or a duplicate settings key.
  Both were re-run hazards specific to a macro; a module loads once and activates once.

### Changed

- Cross-client messages travel on the module's own socket channel instead of borrowing the PF1
  system's and namespacing the payload inside it.
- The **lean buff copies** setting moved from the system's namespace to the module's. Your
  existing choice is carried over automatically the first time a GM loads the world.
- Buff data is untouched: the `(TAG)` convention, `Aura Range: N`, `onlyothers` and every stored
  schedule all keep working exactly as they are. There is no data migration.
- The chip for buffs with no `(TAG)` is labelled **UNTAGGED**, matching the shape of every other
  chip instead of sitting in the row as `(untagged)`.
- **Clicking a name in *Selected Actors* now always removes it.** It only ever removed people you
  had picked by hand, so someone added by targeting their token stayed on the list no matter how
  many times you clicked them.

### Removed

- Both script macros. The engine and the picker are part of the module now — delete your old
  `AURA DISTRIBUTOR` and `MULT-BUFF PICKER` macros, since running the old engine alongside the
  module duplicates every write. A GM is warned on load if either is still present; nothing is
  ever deleted for you.
- The `notifyGM` socket action. It had no caller.
- Four picker buttons. **Clear Manual** and **Clear Targets** cleared one selection list each, but
  *Selected Actors* shows the two merged and never said which list a name came from — so anyone in
  both stayed on screen and the button looked broken. **Clear All** does the job, and a row click
  now removes one person. The two **Refresh** buttons ran the same single line as each other, and
  the lists already redraw on every click and keystroke.
- `Other/` — the stale `V2_*` copies of both scripts. They used different flag keys and were never
  the shipping version.
