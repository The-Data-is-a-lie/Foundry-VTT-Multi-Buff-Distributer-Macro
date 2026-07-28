// =====================================================
// ROLL EVAL — taking the HOST out of a formula
// =====================================================
//
// A granted copy has to carry the HOST's numbers. `@abilities.wis.mod` left in a formula is
// resolved by PF1 against whoever is holding the item, so a copy handed to an ally computes from
// the ALLY's Wisdom — a wrong number that looks entirely right on the sheet.
//
// THE JOB IS SUBSTITUTION, NOT COMPUTATION. That distinction is the whole design. PF1 evaluates
// the change on the recipient's sheet regardless (RollPF.safeRollSync with {maximize: true}), so
// all a copy needs is to contain no reference to the host: `floor(4 / 2)` evaluates to 2 on
// anybody's sheet, and `1d6 + 4` rolls correctly on anybody's sheet.
//
// Trying to compute the number here instead is what the first version got wrong. It gated on
// "does the substituted text look like pure arithmetic", which meant `floor(@abilities.wis.mod/2)`
// was abandoned for containing letters, `1d6 + @abilities.wis.mod` was abandoned for containing a
// die, and both were handed over with the @path still in them. Substituting and stopping there
// handles every one of those cases without a gate to get wrong.
//
// Kept OUT of derive.js so that file stays free of Foundry at import time, which is what lets
// unit-harness.mjs run with no globals installed at all.

/**
 * PF1's own RollPF when it is registered, else Foundry's base Roll.
 *
 * Found by CAPABILITY rather than by name or position: PF1 does
 * `CONFIG.Dice.rolls.unshift(RollPF)`, but indexing [0] would silently pick up whatever another
 * module unshifted afterwards, and matching on `.name` breaks under minification.
 */
function rollClass() {
    const registered = globalThis.CONFIG?.Dice?.rolls;
    if (Array.isArray(registered)) {
        const pf = registered.find(r => typeof r?.safeRollSync === "function");
        if (pf) return pf;
    }
    return globalThis.foundry?.dice?.Roll ?? globalThis.Roll ?? null;
}

/**
 * Replace every `@path` this roll data can satisfy, and leave the rest alone.
 *
 * @returns {string} the formula with the host's values filled in. An unresolvable path stays
 *   written as it was — that is the signal callers key on, and it is deliberately NOT replaced
 *   with 0: a formula we cannot resolve is better handed over intact than silently zeroed.
 */
export function substitute(formula, rollData) {
    const Roll = rollClass();
    if (!Roll?.replaceFormulaData) return String(formula);
    try {
        const text = Roll.replaceFormulaData(String(formula), rollData ?? {}, { missing: undefined, warn: false });
        return (text === undefined || text === null) ? String(formula) : String(text);
    } catch (e) {
        return String(formula);
    }
}

/**
 * Collapse a fully-substituted formula to a single number, when that is possible.
 *
 * COSMETIC ONLY. `floor(7 / 2)` and `3` behave identically on the recipient's sheet; this just
 * spares whoever reads the granted copy from doing the arithmetic. Anything that does not collapse
 * cleanly — a dice term, a value that is not a number — keeps its text and is no less correct for
 * it, which is why there is no failure path here worth reporting.
 *
 * @returns {{ok: boolean, value?: number, text: string}}
 */
export function foundryEvaluator(formula, rollData) {
    const text = substitute(formula, rollData);
    if (text.includes("@")) return { ok: false, text };

    const Roll = rollClass();
    try {
        // safeRollSync is PF1's: it never throws, and sets `.err` on failure OR when a value was
        // replaced with null. Base Foundry only offers safeEval, which throws instead.
        if (typeof Roll?.safeRollSync === "function") {
            const roll = Roll.safeRollSync(text, {}, undefined, { suppressError: true }, { maximize: true });
            if (roll && !roll.err && typeof roll.total === "number" && isFinite(roll.total)) {
                return { ok: true, value: roll.total, text };
            }
            return { ok: false, text };
        }
        if (typeof Roll?.safeEval === "function") {
            const value = Roll.safeEval(text);
            if (typeof value === "number" && isFinite(value)) return { ok: true, value, text };
        }
    } catch (e) { /* not collapsible; the substituted text stands on its own */ }
    return { ok: false, text };
}

/**
 * The `@path` references left in a string that substitution has already had its go at.
 *
 * Deliberately the SAME pattern Foundry's `replaceFormulaData` matches on, because these two must
 * agree about what counts as a path: anything this misses is a reference the picker would fail to
 * warn about, and anything it invents is a warning about nothing.
 *
 * @returns {string[]} each surviving reference written as it appears, `@` included, deduplicated
 *   in first-seen order — a formula that names the same bad path twice is one mistake, not two.
 */
export function survivingPaths(text) {
    const out = [];
    for (const [match] of String(text ?? "").matchAll(/@([a-z.0-9_-]+)/gi)) {
        if (!out.includes(match)) out.push(match);
    }
    return out;
}

/** Levenshtein distance, bounded rows — only ever run over one path segment against its siblings. */
function editDistance(a, b) {
    if (a === b) return 0;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++) {
            row[j] = Math.min(
                prev[j] + 1,                                        // deletion
                row[j - 1] + 1,                                     // insertion
                prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),      // substitution
            );
        }
        prev = row;
    }
    return prev[b.length];
}

/**
 * "Did you mean …?" for a path this roll data cannot satisfy.
 *
 * Walks the path SEGMENT BY SEGMENT rather than flattening the whole roll-data graph, which matters
 * for two reasons: a PF1 actor's roll data is a large object and the picker asks this while the
 * dialog is opening, and a near-miss is only meaningful against the keys that actually exist at the
 * level where the walk died. `@abilties.wis.mod` compares one segment against the top-level keys
 * and finds `abilities` at distance 1; the rest of the path is carried through untouched.
 *
 * @returns {string|null} the corrected path with its `@` prefix, or null when nothing is close
 *   enough — no suggestion is much better than a confidently wrong one.
 */
export function suggestPath(path, rollData) {
    const segments = String(path ?? "").replace(/^@/, "").split(".");
    let node = rollData;
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        // `!= null` deliberately, matching what replaceFormulaData treats as unresolved: a path
        // reaching a null is exactly as unresolvable as one reaching a missing key, and a path
        // reaching 0 is resolved.
        const next = (node && typeof node === "object") ? node[seg] : undefined;
        if (next != null) { node = next; continue; }

        // The walk died here. Siblings are the keys present at THIS level, if there are any —
        // a path that ran off the end of a number has nothing to be near.
        if (!node || typeof node !== "object") return null;
        const wanted = seg.toLowerCase();
        // Generous enough to catch a dropped or doubled letter, tight enough that an unrelated key
        // of a similar length never wins.
        const limit = Math.min(3, Math.max(1, Math.ceil(seg.length / 4)));
        let best = null, bestScore = Infinity;
        for (const key of Object.keys(node)) {
            const score = editDistance(wanted, key.toLowerCase());
            if (score < bestScore) { best = key; bestScore = score; }
        }
        if (best === null || bestScore > limit) return null;
        return `@${[...segments.slice(0, i), best, ...segments.slice(i + 1)].join(".")}`;
    }
    // Every segment resolved — this path was never the problem.
    return null;
}

/**
 * The data `@paths` resolve against.
 *
 * The ITEM's roll data, not the actor's — that is what PF1 itself uses to evaluate a change
 * (`change.mjs`: `rollData ??= this.parent.getRollData()`), and ItemPF.getRollData() returns the
 * actor's roll data with `@item` folded in. Passing only the actor's means `@item.*` resolves
 * against nothing and quietly follows the recipient.
 */
export function rollDataFor(item, actor) {
    try {
        const fromItem = item?.getRollData?.();
        if (fromItem) return fromItem;
    } catch (e) { /* fall through — derived data may not be ready */ }
    try {
        return actor?.getRollData?.() ?? actor?.system ?? {};
    } catch (e) {
        return actor?.system ?? {};
    }
}
