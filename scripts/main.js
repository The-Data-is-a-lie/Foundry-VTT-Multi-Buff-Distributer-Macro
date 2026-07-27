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
import { openPicker } from "./picker.js";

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

    // GM-only and once per world. A failure here must not stop the module loading, so it is
    // reported rather than thrown.
    try { await engine.migrateSettings(); }
    catch (e) { console.warn("AURA DISTRIBUTOR | settings migration failed", e); }

    warnAboutStaleMacros();

    console.log(`AURA DISTRIBUTOR | active (${engine.tuningSummary()}).`);
});

// The module's public surface: game.modules.get("pf1-aura-distributor").api
const api = {
    // The picker
    openPicker,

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

    // Ask a GM client to perform one of the broker's four intents
    request: engine.request,
    servesRequests: engine.servesRequests,
};

/**
 * Two engines running at once means duplicated counters and duplicated writes, and it is the
 * most likely thing to go wrong right after the conversion — somebody still has the old
 * AURA DISTRIBUTOR macro on their hotbar and runs it out of habit.
 *
 * GM only, once, and it NEVER auto-deletes anything: those are the user's own documents, and a
 * module quietly removing macros it did not create would be worse than the duplicate writes.
 */
function warnAboutStaleMacros() {
    if (!game.user.isGM) return;

    // Nothing in this module sets it any more, so a truthy value means the old engine macro has
    // been run in this session.
    if (game.pf1AuraEngineActiveV18) {
        ui.notifications.error(
            "Aura Distributor: the OLD engine macro is also running in this session. "
            + "It duplicates every counter and every write. Reload the client, then delete the macro."
        );
    }

    const stale = (game.macros?.contents ?? []).filter(m =>
        typeof m.command === "string" &&
        (m.command.includes("AURA DISTRIBUTOR") || m.command.includes("pf1AuraEngineActiveV18")));
    if (!stale.length) return;

    const names = stale.map(m => `"${m.name}"`).join(", ");
    console.warn(`AURA DISTRIBUTOR | ${stale.length} leftover macro(s) found: ${names}`);
    ui.notifications.warn(
        `Aura Distributor: ${stale.length} leftover script macro(s) still contain the old engine `
        + `(${names}). Running one alongside the module duplicates every write — delete them when convenient.`,
        { permanent: true }
    );
}
