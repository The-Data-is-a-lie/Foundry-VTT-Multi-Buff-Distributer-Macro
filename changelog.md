# Changelog

Entries are grouped under **Added**, **Changed** and **Fixed**. Each released version's section is
what appears on that version's GitHub release page and behind Foundry's release-notes link, so write
entries for the person using the module, not for the diff.

## Unreleased

### Added

- Packaged as a Foundry module (`pf1-aura-distributor`) instead of two script macros pasted into a
  world by hand. It auto-loads for every client and updates through a manifest URL.

### Changed

- The engine now lives at `scripts/aura-engine.js` inside the module.

### Removed

- `Other/` — the stale `V2_*` copies of both scripts. They used different flag keys and were never
  the shipping version.
