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
export function adConsole(...args) { if (DEBUG) console.log("BUFF DISTRIBUTOR |", ...args); }
/** Errors always surface, regardless of DEBUG. */
export function adError(...args) { console.warn("BUFF DISTRIBUTOR |", ...args); }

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

/**
 * Description HTML as plain text, for the two readers below.
 *
 * A tag becomes a SPACE, not nothing. Foundry wraps every paragraph in <p>, so deleting tags
 * outright fused adjacent blocks into one word:
 *
 *     <p>Aura Range: 10</p><p>5 rounds.</p>   ->   "Aura Range: 105 rounds."
 *
 * and the buff got a 105 ft aura. `\d+` was reading across a paragraph break that no longer
 * existed. It failed in the direction that hides itself — the aura only ever got BIGGER, so the
 * buff still reached everyone it was supposed to and simply reached further, with nothing to
 * notice. A trailing `;` masked it by bounding the digits, which is why the semicolon looked like
 * a terminator; it never was one, and after this it is genuinely optional.
 */
function plainText(html) {
    return String(html ?? "").replace(/(<([^>]+)>)/gi, " ");
}

/** `Aura Range: N` in the description. null when absent; 0 means "no distance limit". */
export function getAuraRange(item) {
    let m = plainText(item.system?.description?.value).match(/Aura\s*Range\s*:\s*(\d+)/i);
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
    // Same reason plainText inserts a space: `<p>only</p><p>others</p>` used to fuse into the
    // marker and switch this on for a buff that never asked for it.
    const text = plainText(name + " " + desc).toLowerCase();
    return text.includes("onlyothers");
}

// ---- Tags, and what the picker shows -------------------------------------------------------
//
// A parenthesised all-caps tag in the buff's name — `(CHAD) Buff #3`, or `Bless (BLESS)` — is the
// table's own "I meant to share this" marker. It is a naming convention with no schema behind it,
// which is exactly why it lives in this file with the rest of the encoding.

/** The bucket buffs with no tag fall into. Deliberately not a valid tag, so it can never clash. */
export const UNTAGGED = "(untagged)";

/**
 * What that bucket is CALLED on screen, as opposed to what it is keyed by.
 *
 * The two have to differ. The sentinel keeps its parentheses and its lowercase precisely because
 * `parseTag` cannot produce such a string, which is what guarantees a buff named `(UNTAGGED) Foo`
 * gets its own chip instead of being swallowed by the no-tag bucket. But the chip row reads
 * `CHAD STATS TAD (untagged)`, and the odd one out looks like a bug rather than a category.
 */
export const UNTAGGED_LABEL = "UNTAGGED";

/** A tag as it should be displayed. Every render site goes through this; none prints the sentinel. */
export const tagLabel = (tag) => (tag === UNTAGGED ? UNTAGGED_LABEL : tag);

/**
 * The tag in a buff's name, or null. First match anywhere, NOT just leading: the README documents
 * the trailing form `Bless (BLESS)` and the live world uses the leading form `(CHAD) Buff #3`,
 * and both have to keep working.
 */
export function parseTag(name) {
    const m = /\(([A-Z]+)\)/.exec(String(name ?? ""));
    return m ? m[1] : null;
}

function normalizeNameForMatch(name) {
    return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Does this buff's name look like it belongs to this token? Kept VERBATIM from the picker, where
 * it used to be a hard filter — one of three rules ANDed together to decide what you were even
 * allowed to see. It is a hint now: it picks which tag chip starts switched on, and nothing else.
 *
 * As a gate it was wrong in both directions. One actor legitimately holds buffs for several
 * identities (a shapeshifter's forms, a summoner's eidolon), and its "no 'counter' in the name"
 * rule hid any innocent buff whose name happened to contain the word — including, in the live
 * world, a `(COUNTER) Aid Another` with eight recipients that could not be revoked because it
 * could not be seen.
 */
export function buffNameMatchesTokenName(buffName, tokenName) {
    let cleanBuffName = String(buffName || "").replace(/\s*\([^)]*\)\s*$/i, "").toLowerCase();
    let normalizedToken = normalizeNameForMatch(tokenName);
    let normalizedBuff = normalizeNameForMatch(cleanBuffName);
    if (!normalizedBuff || !normalizedToken) return false;

    if (normalizedToken.includes(normalizedBuff)) return true;
    let words = cleanBuffName.split(/[^a-z0-9]+/).filter(w => w.length >= 3);
    return words.some(word => normalizedToken.includes(word));
}

/**
 * The buffs on this actor that can be distributed FROM it — the one definition of that, used by
 * the picker's list and by the live-schedules panel alike. Written once because the two used to
 * check it separately: miss a future exclusion in the picker and a schedule becomes unrevokable,
 * miss it in the panel and the backstop under-reports.
 *
 * Two exclusions, and both are by FLAG rather than by name, because the engine writes those flags
 * itself and they cannot be wrong:
 *
 *   counterOf — an engine-generated Host Counter. Distributing one would cancel the buff for
 *               everybody, which is why the reconciler skips them too.
 *   link      — a copy this actor RECEIVED from someone else's aura. Not theirs to share, and
 *               newly necessary: a list that no longer filters by name would otherwise show every
 *               granted copy the character is currently holding.
 */
export function hostBuffsOf(actor) {
    const out = [];
    for (const item of (actor?.items ?? [])) {
        if (item.type !== "buff") continue;
        if (counterOfId(item)) continue;
        if (linkOf(item)) continue;
        out.push(item);
    }
    return out;
}

/**
 * Everything the picker needs to draw its buff list, for one host.
 *
 * @returns {{chips: Array, groups: Array, scheduled: Array, preselected: Array, total: number}}
 *   `groups[0]` is the SCHEDULED group when anything is scheduled. It carries `always: true`,
 *   and the picker must render it whatever the chips and the search box say — a distribution you
 *   cannot see is a distribution you cannot revoke.
 */
export function groupBuffsForPicker(actor, token) {
    const candidates = hostBuffsOf(actor);

    const scheduled = candidates.filter(isScheduled);

    const byTag = new Map();
    for (const item of candidates) {
        const tag = parseTag(item.name) ?? UNTAGGED;
        if (!byTag.has(tag)) byTag.set(tag, []);
        byTag.get(tag).push(item);
    }

    // Untagged last; real tags alphabetical. Stable, so the chip row does not reshuffle itself
    // between renders.
    const tags = [...byTag.keys()].sort((a, b) => {
        if (a === UNTAGGED) return 1;
        if (b === UNTAGGED) return -1;
        return a.localeCompare(b);
    });

    const chips = tags.map(tag => ({
        tag,
        count: byTag.get(tag).length,
        scheduled: byTag.get(tag).filter(isScheduled).length,
    }));

    const groups = [];
    if (scheduled.length) groups.push({ tag: "SCHEDULED", always: true, buffs: scheduled });
    for (const tag of tags) groups.push({ tag, always: false, buffs: byTag.get(tag) });

    // Which chips start switched on, in order of preference:
    //
    //   1. tags with a buff whose name resembles the token's — the old filter's own rule, so the
    //      default view for a normally-tagged character is what it has always been;
    //   2. failing that, EVERY real tag. A character carrying somebody else's tag — a
    //      shapeshifter's borrowed forms — should still see its buffs rather than open to nothing.
    //
    // UNTAGGED is never preselected under any circumstance, not even when it is the only chip the
    // actor has. Distributing a buff nobody bothered to tag stays a deliberate click, and the
    // empty state names the chip to click. Anything already SCHEDULED shows regardless.
    const realTags = tags.filter(tag => tag !== UNTAGGED);
    const matched = realTags.filter(tag =>
        byTag.get(tag).some(b => buffNameMatchesTokenName(b.name, token?.name)));
    const preselected = matched.length ? matched : realTags;

    return { chips, groups, scheduled, preselected, total: candidates.length };
}

/**
 * Which of `grouping`'s TAG groups to render, given the active chips and the search box.
 *
 * Deliberately never returns the SCHEDULED group: that one is unconditional, and leaving it to
 * the caller means no filter written here can ever hide a live distribution by accident.
 *
 * An empty `activeChips` means "show nothing", NOT "show everything". The inverse used to be
 * true, and it is how a token whose name matched no tag opened to every buff on the sheet,
 * untagged included.
 */
export function sectionsToRender(grouping, activeChips, query = "") {
    const q = String(query ?? "").trim().toLowerCase();
    const alreadyShown = new Set(grouping.scheduled.map(b => b.id));
    const out = [];
    for (const g of grouping.groups) {
        if (g.always) continue;
        if (!activeChips.has(g.tag)) continue;
        let buffs = g.buffs.filter(b => !alreadyShown.has(b.id));
        if (q) buffs = buffs.filter(b => (b.name ?? "").toLowerCase().includes(q));
        if (buffs.length) out.push({ title: g.tag, always: false, buffs });
    }
    return out;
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
        // Each directive takes an optional trailing `;` with it. Tables write `Aura Range: 10;`
        // — the semicolon reads as a terminator even though nothing parses it as one — and the
        // strip used to stop at the digits, leaving the `;` behind on every copy handed out.
        .replace(/Aura\s*Range\s*:\s*\d+\s*;?/gi, "")
        .replace(/onlyothers\s*;?/gi, "")
        // `;` counts as empty here for the same reason. A block left holding only the separator
        // between two directives (`Aura Range: 10; onlyothers`) is not whitespace, so it used to
        // survive as a lone `<p>;</p>` at the top of the recipient's description.
        .replace(/<p>(\s|;|<br\s*\/?>|&nbsp;)*<\/p>/gi, "")   // collapse blocks we just emptied
        .trim();
}
