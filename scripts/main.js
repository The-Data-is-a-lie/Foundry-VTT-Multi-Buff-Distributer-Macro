// =====================================================
// PF1 AURA DISTRIBUTOR — module entry point
// =====================================================
//
// SCAFFOLD STAGE. `aura-engine.js` is still the verbatim macro body: it reads `game`, `canvas`
// and `game.settings` at import time, because a macro only ever ran once the world was live.
// Foundry imports a module's `esmodules` at the very START of initialization — before `init`,
// long before `canvas.tokens` exists — so importing it statically would throw on
// `canvas.tokens.placeables` and take the whole module down with it.
//
// Deferring to `ready` reproduces exactly when a hotbar macro used to run, which is what makes
// this step a pure move: the engine's own code is byte-for-byte unchanged. The next step lifts
// the side effects into `init`/`ready` properly and this file grows into the real lifecycle.
Hooks.once("ready", () => {
    import("./aura-engine.js").catch(e =>
        console.error("AURA DISTRIBUTOR | failed to load the engine", e));
});
