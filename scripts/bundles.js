// =====================================================
// BUFF BUNDLES — reading another module's grouping, for the picker
// =====================================================
//
// pf1-buff-bundles lets a character group buffs into named bundles and toggle the group on or off
// from the Buffs tab. This file is the ONE place that knows the shape of that data, so if the
// bundles module ever changes how it stores membership, this is the only file that moves.
//
// A SOFT dependency, deliberately. Bundles live in a plain actor flag under the same "world" scope
// this module already uses, so nothing here needs pf1-buff-bundles to be installed, declared in
// module.json, or loaded first — with the flag absent every actor simply has no bundles and the
// picker shows no BUNDLES section. Reading only: this module never creates, edits or deletes a
// bundle. All coupling points one way.
//
// WHY A BUNDLE NEEDS NO RANGE OF ITS OWN. The reconciler already computes range per host buff
// (computePlan reads each buff's own `Aura Range:`), and eligibility is per buff too. So handing a
// bundle to somebody is nothing more than writing the same schedule onto each member, and every
// member keeps radiating at its own range for free. The bundle is a way to select buffs, not a
// thing the engine ever hears about.

import { FLAG_SCOPE, getAuraRange, hostBuffsOf, parseTag } from "./aura-buff.js";

/** The bundles module's own key, under the same flag scope. Its storage, our read. */
const BUNDLES_KEY = "buffBundles";

/**
 * The raw flag, tolerating every way it can be missing: module not installed, actor never given a
 * bundle, or a flag corrupted into something that is not an object.
 */
function rawBundles(actor) {
    let raw;
    try {
        raw = actor?.getFlag ? actor.getFlag(FLAG_SCOPE, BUNDLES_KEY)
                             : actor?.flags?.[FLAG_SCOPE]?.[BUNDLES_KEY];
    } catch (e) {
        return {};
    }
    return (raw && typeof raw === "object" && !Array.isArray(raw)) ? raw : {};
}

/**
 * Distinct ranges across a set of buffs, ordered for display: finite ranges ascending, then 0
 * (which the engine reads as unlimited-but-scheduled), with the rangeless counted separately
 * because they are the surprising case — a member with no `Aura Range:` line skips the distance
 * check entirely and reaches every scheduled character anywhere on the scene.
 */
function summariseRanges(buffs) {
    const finite = new Set();
    let infinite = false;
    let rangeless = 0;
    for (const b of buffs) {
        const r = getAuraRange(b);
        if (r === null) rangeless++;
        else if (r === 0) infinite = true;
        else finite.add(r);
    }
    const ranges = [...finite].sort((a, b) => a - b);
    if (infinite) ranges.push(0);
    return { ranges, rangeless };
}

/**
 * Every bundle on this actor, resolved for the picker's BUNDLES section.
 *
 * @returns {Array<{id, name, tag, members, skipped, ranges, rangeless, total}>} sorted by name.
 *   `members` are the buffs this host can actually distribute; `skipped` are members that exist but
 *   cannot go out — a copy this actor RECEIVED from someone else's aura, or an engine-generated
 *   counter. They are reported rather than hidden so the row's buff count matches what the sheet
 *   shows. Member ids that no longer resolve are dropped silently: bundles prune lazily, and a
 *   deleted buff is not a fact the picker can do anything about.
 */
export function bundlesForPicker(actor) {
    const raw = rawBundles(actor);
    const entries = Object.entries(raw);
    if (!entries.length) return [];

    // One pass over the actor's items, reused for every bundle. `hostBuffsOf` is the same rule the
    // buff list uses, so a member is distributable here exactly when it is listed there.
    const byId = new Map();
    for (const item of (actor?.items ?? [])) byId.set(item.id, item);
    const distributable = new Set(hostBuffsOf(actor).map(i => i.id));

    const out = [];
    for (const [id, b] of entries) {
        const memberIds = Array.isArray(b?.memberIds) ? b.memberIds : [];
        const members = [];
        const skipped = [];
        const seen = new Set();

        for (const memberId of memberIds) {
            if (seen.has(memberId)) continue;
            seen.add(memberId);
            const item = byId.get(memberId);
            if (!item) continue;
            if (distributable.has(item.id)) members.push(item);
            else skipped.push(item);
        }

        const name = String(b?.name ?? "Bundle");
        out.push({
            id, name,
            tag: parseTag(name),
            members, skipped,
            total: members.length + skipped.length,
            ...summariseRanges(members),
        });
    }

    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
}

/**
 * `memberId -> {id, name, size}` for one actor, for the live-schedules panel. The panel walks
 * buffs, not bundles, so it needs the mapping the other way round.
 *
 * `size` is the number of DISTRIBUTABLE members, which is what lets the panel tell "the whole
 * bundle is out there" from "three of its four buffs are" without reading the flag a second time.
 */
export function bundleByMemberId(actor) {
    const out = new Map();
    for (const bundle of bundlesForPicker(actor)) {
        const entry = { id: bundle.id, name: bundle.name, size: bundle.members.length };
        for (const item of bundle.members) out.set(item.id, entry);
    }
    return out;
}

/**
 * Group a flat list of live schedules into what the panel draws.
 *
 * A bundle collapses to ONE row only when it is genuinely acting as one: every distributable
 * member is scheduled, and all of them to exactly the same people. Anything less renders as
 * ordinary per-buff rows that merely NAME the bundle.
 *
 * That restraint is the whole point. Nothing records that a set of buffs was assigned as a bundle
 * — the schedule lives on the member buffs, and the bundle is only how they were selected. So a
 * group that claimed to be a unit without checking would be guessing, and its single ✕ would
 * revoke a schedule the bundle never created.
 *
 * @param {Array<{buffId, hostActorId, recipients, bundle}>} schedules rows from liveSchedules().
 * @returns {Array<{key, kind: "single"|"bundle", rows, name, size, unified}>} in the order their
 *   first row appeared, so grouping never reshuffles the panel.
 */
export function groupSchedules(schedules) {
    const groups = [];
    const byBundle = new Map();

    for (const row of schedules) {
        if (!row.bundle) { groups.push({ key: row.buffId, kind: "single", rows: [row] }); continue; }
        const key = `${row.hostActorId}|${row.bundle.id}`;
        if (!byBundle.has(key)) {
            const g = { key, kind: "bundle", rows: [], name: row.bundle.name, size: row.bundle.size };
            byBundle.set(key, g);
            groups.push(g);   // placed in order, then filled — a bundle sits where its first member was
        }
        byBundle.get(key).rows.push(row);
    }

    const recipientKey = (row) => [...row.recipients.map(r => r.id)].sort().join(",");
    for (const g of byBundle.values()) {
        const first = recipientKey(g.rows[0]);
        g.unified = g.rows.length === g.size && g.rows.every(r => recipientKey(r) === first);
    }
    return groups;
}
