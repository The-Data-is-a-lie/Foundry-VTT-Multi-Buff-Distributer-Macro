// =====================================================
// PF1 AURA DISTRIBUTOR — module entry point
// =====================================================
//
// This file owns *when* things happen; every other file owns *what* happens. It is the only
// place allowed to touch `Hooks`, `game.settings.register` or a timer, and it does none of those
// at import time either — Foundry imports esmodules before `init`, so all of it hangs off a
// lifecycle hook. Keeping that rule is what lets the engine be imported into plain Node by the
// test harnesses without a vm sandbox.

import * as engine from "./reconciler.js";

export const MODULE_ID = engine.MODULE_ID;

Hooks.once("init", () => {
    engine.registerSettings();

    // Published in `init` so anything loading after us can find it during `setup`/`ready`.
    const module = game.modules.get(MODULE_ID);
    if (module) module.api = api;
});

Hooks.once("ready", async () => {
    // Registers the hooks and the GM socket listener, seeds token positions from the drawn
    // canvas and starts the audit timer. Idempotent, and undone by engine.deactivate().
    engine.activate();

    publishLegacyApi();

    // GM-only and once per world. A failure here must not stop the module loading, so it is
    // reported rather than thrown.
    try { await engine.migrateSettings(); }
    catch (e) { console.warn("AURA DISTRIBUTOR | settings migration failed", e); }

    console.log(`AURA DISTRIBUTOR | active (${engine.tuningSummary()}).`);
});

// The module's public surface: game.modules.get("pf1-aura-distributor").api
const api = {
    // Reading buff metadata
    getAuraRange: engine.getAuraRange,
    isItemActive: engine.isBuffActive,

    // Driving reconciliation
    scheduleChanged: engine.scheduleChanged,
    force: engine.force,
    tick: engine.tick,
    idle: engine.idle,

    // Housekeeping
    cleanupOrphans: engine.sweepOrphans,
    rebuildGrantedCopies: engine.rebuildGrantedCopies,

    // The lean-copies world setting
    getLeanCopies: engine.getLeanCopies,
    setLeanCopies: engine.setLeanCopies,

    // Live session state — what to look at when a world starts to feel slow
    stats: engine.stats,

    // Lifecycle, for anyone who needs to stop the engine without disabling the module
    activate: engine.activate,
    deactivate: engine.deactivate,

    // GM-side execution. Step 5 replaces this with a real request/response broker.
    request: engine.request,
    servesRequests: engine.servesRequests,
};

// TRANSITIONAL — deleted in the step that brings the picker into the module.
//
// The picker is still a pasted macro and reaches the engine through the globals the macro
// version published. Nothing outside this repo references either name (verified by grep across
// pf1-conditional-applier, pf1-buff-bundles and Foundry_VTT_Pf_1e_Handy_Macros), so these exist
// purely to keep a hotbar picker working across the conversion. They never ship in v1.0.0.
function publishLegacyApi() {
    game.pf1LinkedBuffs = game.pf1LinkedBuffs || {};
    game.pf1LinkedBuffs.gmExec = { request: engine.request };
    game.pf1LinkedBuffs.aura = {
        getAuraRange: engine.getAuraRange,
        isItemActive: engine.isBuffActive,
        idle: engine.idle,
        auditTick: engine.tick,
        forceReconcile: engine.force,
        cleanupOrphans: engine.sweepOrphans,
        rebuildGrantedCopies: engine.rebuildGrantedCopies,
        setLeanCopies: engine.setLeanCopies,
        getLeanCopies: engine.getLeanCopies,
        scheduleChanged: engine.scheduleChanged,
        stats: engine.stats,
    };
    game.pf1AuraEngineActiveV18 = true;
}
