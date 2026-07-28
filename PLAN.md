# PLAN — convert the aura macros into the `pf1-buff-distributor` module

Two hand-pasted PF1e macros become an installable module: any player can put any buff on anyone,
nothing scheduled can ever be invisible in the picker, and a non-GM's save reports real success or
real failure. Steps 1–9 are done on `feat/module-conversion`. What remains is the release.

## Done

- [x] **1 — Scaffold.** `module.json`, `package.json`, `changelog.md`, `LICENSE`; `Other/` deleted. `8420f15` `90e1944`
- [x] **2 — Lifecycle.** `main.js` split from `reconciler.js`; side effects into `Hooks.once`; harnesses off `node:vm` onto `mock-foundry.mjs`. `373c02f`
- [x] **3 — Own namespaces.** Socket, settings and API onto `pf1-buff-distributor`; one-shot `leanCopies` setting migration. `809d25b`
- [x] **4 — Pure extraction.** `aura-buff.js` and `derive.js`, with unit tests. `e16a35d`
- [x] **5 — GM broker.** Intent-level actions, `activeGM` election, awaited acks, read-back verification for every user. `274fa98` `5da72a5` `452c8a8`
- [x] **6 — Picker into the module.** `picker.js` + scoped `styles/picker.css`; both macros deleted; stale-macro warning added. `842b5bc`
- [x] **7 — Entry points.** Token HUD, actor sheet, keybinding, compendium macro. `904b889` `59ebd28`
- [x] **8 — Tag chips.** Grouping replaces the AND-filter; exclusion by `counterOf`/`link` flag, never by name; anything with recipients renders in `SCHEDULED`. `0f1895a` `e1974f0`
- [x] **9 — Live-schedules overview.** GM-only panel with per-row revoke. `86dcc8a`
- [x] **Post-step tidy.** README rewrite + `release.ps1` retarget `9430ee8`; module id renamed to `pf1-buff-distributor` `4408888`; macro pack rebuilt `8e7f74b`; picker styling and module splits `b4e7543` `6c84c08` `b2c28b6`

## To do — 10, release v1.0.0

1. **Rename the GitHub repo** `Foundry-VTT-Multi-Buff-Distributer-Macro` → `pf1-buff-distributor`
   and update `origin`. `module.json`'s `manifest`/`download`/`readme` URLs already point at the new
   name, so a manifest install 404s until this happens. Do it before the first release, not after.
2. **Live check in a test world** — all four entry points open the picker on the right host; a
   *player* client saves a schedule and sees a real success/failure; overview revoke removes the
   granted copies; the six live schedules in the development world are all reachable in the picker.
3. **Green gates:** `npm test`, `npm run test:perf`, and `packs/macros` present — `release.ps1`
   refuses to ship without a prebuilt pack (rebuilding needs Foundry closed for the LevelDB lock).
4. **Merge `feat/module-conversion` → `main`** via PR.
5. **`./release.ps1 -Version 1.0.0 -DryRun`** first; then the real run with `-NoPublish` until the
   package is registered on foundryvtt.com. It rolls `## Unreleased` into the version section,
   builds the zip, tags, and creates the GitHub release.
6. **Install from the manifest URL into a scratch world** to confirm the published artifact works.

### Before telling anyone to update

- Confirm `game.users.activeGM` on the actual v13 build; the lowest-id-active-GM fallback is already
  in `gm-broker.js` if it is missing.
- Warn players in advance: the old picker macro on a hotbar hard-stops, and running the old
  `AURA DISTRIBUTOR` engine alongside the module duplicates every write. The module warns a GM on
  load but never deletes their macros.

## Constraints that still bind

- **Module id `pf1-buff-distributor` is frozen** — it is the socket channel, the settings namespace
  and the install directory name (`Data/modules/pf1-buff-distributor/`).
- **`"socket": true` is load-bearing** — without it Foundry does not relay `module.<id>` messages.
- **`FLAG_SCOPE = "world"` is permanent.** No buff data migrates; `(TAG)`, `Aura Range: N` and
  `onlyothers` keep working, and disabling the module leaves the old macros reading the same data.
  `manifest-harness.mjs` asserts this.
- **No bundler.** Foundry serves ESM natively; the harnesses test the exact files it loads.
- **Pure moves and behaviour changes never share a commit.**

## Deferred, not in 1.0

- ApplicationV2 rewrite of the picker.
- Moving `Aura Range` / `onlyothers` / `(TAG)` out of names and descriptions into real item flags —
  correct long-term, but it is the one change here that disabling the module can't undo. Keeping the
  parsing behind `aura-buff.js` is what makes it a later one-file project.
