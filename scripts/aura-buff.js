// =====================================================
// AURA BUFF — how engine control data is encoded on a PF1 buff item
// =====================================================
//
// Everything the engine knows about a buff comes from one of two places, and both of them are
// conventions rather than schema:
//
//   * The DESCRIPTION HTML, scraped with a regex: `Aura Range: N` and the word `onlyothers`.
//   * FLAGS under scope "world": `eligibleActors`, `link`, `counterOf`.
//
// This file is the only place that knows either of those. That is the whole point of the seam:
// moving the control syntax onto real item flags — the correct long-term design — becomes a
// one-file change instead of a hunt through the reconciler. Nothing here reads `game`, `canvas`
// or a setting, so it is all directly unit-testable.

// ---- Logging -------------------------------------------------------------------------------
// DEBUG gates all per-pass tracing. Leave it OFF in play: the hot loop can emit thousands of
// lines per second, and DevTools retains every logged object *by reference*, which blocks GC
// for the whole session (crbug 40582017) — a large part of why lag used to build up until a
// client reload. Errors below still log unconditionally.
//
// The log helpers live here, in the lowest-level file, so `DEBUG` has exactly one definition
// rather than one per file that wants to trace.
export const DEBUG = false;
export function adConsole(...args) { if (DEBUG) console.log("AURA DISTRIBUTOR |", ...args); }
/** Errors always surface, regardless of DEBUG. */
export function adError(...args) { console.warn("AURA DISTRIBUTOR |", ...args); }

// ---- Flags ---------------------------------------------------------------------------------
// Scope "world" is PERMANENT. See the note in reconciler.js: migrating would mean walking every
// sidebar actor and every unlinked token's synthetic actor on every scene, and leaving it means
// disabling the module leaves the old macros reading exactly the same data.
export const FLAG_SCOPE = "world";

/** The schedule: actor ids this host buff should be distributed to. Never null — always an array. */
export function eligibleOf(item) {
    const ids = item?.getFlag?.(FLAG_SCOPE, "eligibleActors");
    return Array.isArray(ids) ? ids : [];
}

/** True when this buff is scheduled to be distributed to somebody. The one "is this an aura host" test. */
export function isScheduled(item) {
    return eligibleOf(item).length > 0;
}

/**
 * Set on a GRANTED COPY, naming where it came from:
 * `{ sourceTokenId, sourceActorId, range }`. Absent on anything the actor owns itself.
 */
export function linkOf(item) {
    return item?.getFlag?.(FLAG_SCOPE, "link") ?? null;
}

/**
 * Set on an engine-generated Host Counter, holding the id of the host buff it negates.
 * This is the exact, engine-written marker for "the engine made this" — as opposed to guessing
 * from the name, which is what used to hide innocent buffs whose names contained "counter".
 */
export function counterOfId(item) {
    return item?.getFlag?.(FLAG_SCOPE, "counterOf") ?? null;
}

// ---- Control syntax in the description ------------------------------------------------------

/** `Aura Range: N` in the description. null when absent; 0 means "no distance limit". */
export function getAuraRange(item) {
    let text = (item.system?.description?.value || "").replace(/(<([^>]+)>)/gi, "");
    let m = text.match(/Aura\s*Range\s*:\s*(\d+)/i);
    return m ? Number(m[1]) : null;
}

/** Is the buff switched on, on its owner's sheet? */
export function isBuffActive(item) {
    return item.system?.active ?? false;
}

/**
 * The `onlyothers` marker: this buff benefits everyone it is granted to, but not its host.
 * Read from name AND description, so it can be written wherever is convenient.
 */
export function hasOnlyOthers(item) {
    const name = item.name || "";
    const desc = item.system?.description?.value || "";
    const text = (name + " " + desc).replace(/(<([^>]+)>)/gi, "").toLowerCase();
    return text.includes("onlyothers");
}

/**
 * `Aura Range: N` and the `onlyothers` marker are instructions to THIS engine, not information
 * for whoever ends up holding the buff — a recipient reading "Aura Range: 60" on their own copy
 * is being shown a config file. Strip them from everything we generate; never from a host buff,
 * which is where getAuraRange and hasOnlyOthers actually read them from.
 */
export function stripControlSyntax(html) {
    if (typeof html !== "string" || !html) return html;
    return html
        .replace(/Aura\s*Range\s*:\s*\d+/gi, "")
        .replace(/onlyothers/gi, "")
        .replace(/<p>(\s|<br\s*\/?>|&nbsp;)*<\/p>/gi, "")   // collapse blocks we just emptied
        .trim();
}
