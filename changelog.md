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

### Removed

- The `notifyGM` socket action. It had no caller.

### Removed

- `Other/` — the stale `V2_*` copies of both scripts. They used different flag keys and were never
  the shipping version.
