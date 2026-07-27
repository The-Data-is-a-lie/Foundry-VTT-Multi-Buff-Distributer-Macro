// =====================================================
// PF1 BUFF DISTRIBUTOR — module entry point
// =====================================================
//
// This file owns *when* things happen; every other file owns *what* happens. It is the only
// place allowed to touch `Hooks`, `game.settings.register` or a timer, and it does none of those
// at import time either — Foundry imports esmodules before `init`, so all of it hangs off a
// lifecycle hook. Keeping that rule is what lets the engine be imported into plain Node by the
// test harnesses without a vm sandbox.

import * as engine from "./reconciler.js";
// Straight from the module that owns the concept. The reconciler used to re-export these, but
// picker.js and overview.js always bypassed that and imported here — main.js was the only
// consumer keeping the pass-through alive.
import { getAuraRange, isBuffActive } from "./aura-buff.js";
import { openPicker } from "./picker.js";
import { liveSchedules, openOverview } from "./overview.js";

export const MODULE_ID = engine.MODULE_ID;

Hooks.once("init", () => {
    engine.registerSettings();

    // Where the sheet buttons may appear. World-scoped: the GM decides for the whole table.
    // Registered here so they exist before the first sheet renders and reads them.
    game.settings.register(MODULE_ID, "showTopButton", {
        name: "Buff Distributor: button at the top of the sheet",
        hint: "Show a Distribute Buffs button just below the actor sheet's tab bar, visible on every tab.",
        scope: "world", config: true, type: Boolean, default: true, onChange: rerenderActorSheets,
    });
    game.settings.register(MODULE_ID, "showUtilityButton", {
        name: "Buff Distributor: button in Utility Functions",
        hint: "Show a Distribute Buffs button at the bottom of the character sheet's Settings "
            + "tab, under Utility Functions.",
        scope: "world", config: true, type: Boolean, default: true, onChange: rerenderActorSheets,
    });

    // A button in the module's settings section that opens the live-schedules panel. A settings
    // MENU rather than a setting, because there is nothing to store: it is a viewer. The launcher
    // is the smallest thing Foundry accepts here — SettingsConfig only ever calls render(true) on
    // it — and it is guarded because that is an implementation detail of core's settings sheet.
    try {
        game.settings.registerMenu(MODULE_ID, "schedulesOverview", {
            name: "Live aura schedules",
            label: "Show live schedules",
            hint: "Everything this module is currently distributing, across the whole world, with a revoke button per row.",
            icon: "fa-solid fa-tower-broadcast",
            restricted: true,
            type: class { render() { openOverview(); return this; } },
        });
    } catch (e) {
        console.warn("BUFF DISTRIBUTOR | could not register the schedules settings menu", e);
    }

    // ---- Entry points. All four end up at the same api.openPicker(token). ----

    // Actor sheet. AppV1 sheets fire renderActorSheet; AppV2 (pf1 on Foundry v13) fires
    // renderActorSheetV2, and a world can have both kinds open at once.
    for (const hook of ["renderActorSheet", "renderActorSheetV2"]) Hooks.on(hook, onRenderActorSheet);

    // Token HUD — the cleanest match for a token-scoped feature. No host resolution needed at
    // all: you clicked the token, so that IS the host.
    Hooks.on("renderTokenHUD", onRenderTokenHUD);

    // No default key (editable: []) so it can never collide with another module or with core —
    // the user assigns one under Configure Controls. Discovery comes from the visible buttons.
    game.keybindings.register(MODULE_ID, "openPicker", {
        name: "Distribute Aura Buffs",
        hint: "Open the aura recipient picker for the selected token.",
        editable: [],
        onDown: () => { openPickerForControlled(); return true; },
    });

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
    catch (e) { console.warn("BUFF DISTRIBUTOR | settings migration failed", e); }

    warnAboutStaleMacros();

    console.log(`BUFF DISTRIBUTOR | active (${engine.tuningSummary()}).`);
});

// The module's public surface: game.modules.get("pf1-buff-distributor").api
const api = {
    // The picker, and the world-wide view of what it has scheduled
    openPicker,
    openOverview,
    liveSchedules,

    // Reading buff metadata
    getAuraRange,
    isItemActive: isBuffActive,

    // Driving reconciliation
    scheduleChanged: engine.scheduleChanged,
    force: engine.force,
    tick: engine.auditTick,
    idle: engine.reconcileIdle,

    // Housekeeping
    cleanupOrphans: engine.sweepOrphans,
    rebuildGrantedCopies: engine.rebuildGrantedCopies,

    // The lean-copies world setting
    getLeanCopies: engine.leanCopies,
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

// =====================================================
// Entry points
// =====================================================
//
// The schedule is written onto a HOST BUFF, and the aura is measured from a HOST TOKEN, so every
// route into the picker has to end up holding one token. Where they differ is only in how much
// they already know:
//
//   Token HUD   — unambiguous; you clicked it.
//   Sheet       — the actor may have several tokens on the scene, or none.
//   Keybinding  — whatever is controlled.
//   Macro       — same as the keybinding.

// Two classes, not one. The HUD button is a round pf1 `.control-icon`; the sheet buttons are
// boxed text. Sharing a class would mean the box styling in picker.css landed on the HUD icon
// and visibly broke it.
const HUD_BTN_CLASS = "pf1-buff-distributor-btn";
const SHEET_BTN_CLASS = "pf1-buff-distributor-sheet-btn";
const TIP = "Choose who this character's aura buffs are distributed to.";

const showing = (key) => {
    try { return game.settings.get(MODULE_ID, key); } catch { return true; }
};

// Re-render every open actor sheet so a flipped setting takes effect without reopening. AppV1
// keeps its windows in ui.windows; AppV2 (v13) tracks them in foundry.applications.instances.
function rerenderActorSheets() {
    const apps = [...Object.values(ui.windows ?? {}),
                  ...(foundry.applications?.instances?.values?.() ?? [])];
    for (const app of apps) if (app?.actor) app.render(false);
}

/**
 * Pick the token an actor's auras should radiate from. One token is the answer; several is a
 * question only the user can settle; none means there is nothing to measure a range from.
 */
async function resolveHostToken(actor) {
    const tokens = actor?.getActiveTokens?.() ?? [];
    if (tokens.length === 1) return tokens[0];
    if (!tokens.length) {
        ui.notifications.warn(`${actor?.name ?? "That actor"} has no token on this scene, so there is nothing to measure an aura from.`);
        return null;
    }
    return chooseToken(tokens);
}

function chooseToken(tokens) {
    const options = tokens
        .map((t, i) => `<option value="${i}">${foundry.utils.escapeHTML?.(t.name) ?? t.name}</option>`)
        .join("");
    return new Promise((resolve) => {
        new Dialog({
            title: "Which token is the aura host?",
            content: `<form><div class="form-group"><label>Token</label>`
                + `<select name="idx" style="flex:1;">${options}</select></div></form>`,
            buttons: {
                ok: {
                    label: "Open picker",
                    callback: (html) => resolve(tokens[Number(html.find("[name=idx]").val())] ?? null),
                },
                cancel: { label: "Cancel", callback: () => resolve(null) },
            },
            default: "ok",
            close: () => resolve(null),
        }).render(true);
    });
}

/** The keybinding and the compendium macro both land here. */
async function openPickerForControlled() {
    const controlled = canvas.tokens?.controlled ?? [];
    if (controlled.length === 1) return openPicker(controlled[0]);
    if (controlled.length > 1) {
        const chosen = await chooseToken(controlled);
        return chosen ? openPicker(chosen) : undefined;
    }
    ui.notifications.warn("Select the token whose aura buffs you want to distribute.");
}

function makeSheetButton(actor, label) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = SHEET_BTN_CLASS;
    btn.title = TIP;
    // `inert` on the icon mirrors pf1's own buttons — it keeps the <i> from becoming the
    // click target.
    btn.innerHTML = `<i class="fa-solid fa-tower-broadcast" inert></i> ${label}`;
    btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const token = await resolveHostToken(actor);
        if (token) openPicker(token);
    });
    return btn;
}

// Fires on every (re)render. Both buttons are removed up front and only the enabled ones
// re-added, which is what makes turning a setting off actually clear one on the next render.
//
// Uses app.element (the outer window) rather than the render hook's html argument: AppV1 only
// hands the inner content there, and one root has to serve both injection sites.
function onRenderActorSheet(app) {
    try {
        const actor = app?.actor ?? app?.document;
        if (!actor?.items || actor.isOwner === false) return;
        const root = app?.element?.jquery ? app.element[0] : app?.element;
        if (!root?.querySelector) return;

        root.querySelectorAll(`.${SHEET_BTN_CLASS}`).forEach(el => el.remove());

        if (showing("showTopButton")) {
            // pf1's character and NPC sheets have NO .sheet-header: their form's first children
            // are the tab nav and then <section class="primary-body">. Sitting between the two
            // keeps the button visible on every tab instead of scrolling away with the content.
            const nav = root.querySelector("nav.sheet-navigation.tabs");
            const btn = makeSheetButton(actor, "Distribute Buffs");
            if (nav) nav.after(btn);
            else root.querySelector("section.primary-body")?.prepend(btn);
        }

        if (showing("showUtilityButton")) {
            // The Utility Functions column has no class of its own, but the point-buy button
            // inside it does — so take that button's parent. Falls back to the column's position
            // under .base-setup. Absent entirely on sheets with no Settings tab (lite/loot NPCs,
            // vehicles), in which case we just skip. appendChild is what puts us UNDER Apply
            // Conditionals when pf1-conditional-applier is also installed.
            const col = root.querySelector('.tab[data-tab="settings"] button.pointbuy-calculator')?.parentElement
                     ?? root.querySelector('.tab[data-tab="settings"] .base-setup > div.flexcol:not(.spellbook-usage)');
            if (col) col.appendChild(makeSheetButton(actor, "Distribute Buffs"));
        }
    } catch (err) {
        console.error("BUFF DISTRIBUTOR | sheet button error:", err);
    }
}

function onRenderTokenHUD(hud, html) {
    try {
        const token = hud?.object;
        if (!token?.actor || token.actor.isOwner === false) return;
        const root = html?.jquery ? html[0] : html;
        // The HUD's two button columns. Right is where pf1 keeps its own extras; left is the
        // fallback if a future layout drops it.
        const col = root?.querySelector?.(".col.right") ?? root?.querySelector?.(".col.left");
        if (!col) return;

        col.querySelector(`.${HUD_BTN_CLASS}`)?.remove();

        const btn = document.createElement("div");
        btn.className = `control-icon ${HUD_BTN_CLASS}`;
        btn.title = TIP;
        btn.innerHTML = `<i class="fa-solid fa-tower-broadcast"></i>`;
        btn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            openPicker(token);
        });
        col.appendChild(btn);
    } catch (err) {
        console.error("BUFF DISTRIBUTOR | token HUD button error:", err);
    }
}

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
            "Buff Distributor: the OLD engine macro is also running in this session. "
            + "It duplicates every counter and every write. Reload the client, then delete the macro."
        );
    }

    // These two literals are the OLD macro's own text and must NOT be renamed along with this
    // module. The banner it printed was "AURA DISTRIBUTOR" and the global it set was
    // pf1AuraEngineActiveV18; changing either string here would quietly stop the scan finding
    // anything, which is the single case it exists for.
    const stale = (game.macros?.contents ?? []).filter(m =>
        typeof m.command === "string" &&
        (m.command.includes("AURA DISTRIBUTOR") || m.command.includes("pf1AuraEngineActiveV18")));
    if (!stale.length) return;

    const names = stale.map(m => `"${m.name}"`).join(", ");
    console.warn(`BUFF DISTRIBUTOR | ${stale.length} leftover macro(s) found: ${names}`);
    ui.notifications.warn(
        `Buff Distributor: ${stale.length} leftover script macro(s) still contain the old engine `
        + `(${names}). Running one alongside the module duplicates every write — delete them when convenient.`,
        { permanent: true }
    );
}
