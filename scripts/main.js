// =====================================================
// PF1 AURA DISTRIBUTOR — module entry point
// =====================================================
//
// This file owns *when* things happen; every other file owns *what* happens. It is the only
// place allowed to touch `Hooks`, `game.settings.register` or a timer at import time, and it
// does none of those either — Foundry imports esmodules before `init`, so all of it hangs off a
// lifecycle hook. Keeping that rule is what lets the engine be imported into plain Node by the
// test harnesses without a vm sandbox.

import * as engine from "./reconciler.js";

export const MODULE_ID = "pf1-aura-distributor";

Hooks.once("init", () => {
    engine.registerSettings();
});

Hooks.once("ready", () => {
    // Registers the hooks and the GM socket listener, seeds token positions from the drawn
    // canvas and starts the audit timer. Idempotent, and undone by engine.deactivate().
    engine.activate();

    publishLegacyApi();

    console.log(`AURA DISTRIBUTOR | active (${engine.tuningSummary()}).`);
});

// The picker is still a pasted macro at this step, and it reaches the engine through the globals
// the macro version published. Step 3 moves the real API to game.modules.get(MODULE_ID).api and
// keeps these as a transitional shim; step 6 brings the picker into the module and deletes them.
function publishLegacyApi() {
    game.pf1LinkedBuffs = game.pf1LinkedBuffs || {};
    game.pf1LinkedBuffs.gmExec = { request: engine.request };
    game.pf1LinkedBuffs.aura = {
        getAuraRange: engine.getAuraRange,
        isItemActive: engine.isHostActive,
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
