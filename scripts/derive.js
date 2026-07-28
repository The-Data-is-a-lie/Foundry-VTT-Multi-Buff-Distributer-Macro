// =====================================================
// DERIVE — turning a host buff into the document we actually create
// =====================================================
//
// Two derivations already exist and differ in policy, which is what makes this a real seam
// rather than a hypothetical one:
//
//   * a GRANTED COPY handed to a recipient — formulas resolved against the HOST, control syntax
//     stripped, and either the host's full description or a one-line "Granted by <host>";
//   * a HOST COUNTER kept on the host itself — the same resolved data with every numeric change
//     and formula negated, so an `onlyothers` buff benefits everyone except its owner.
//
// Both are pure functions of the documents handed in. Nothing here writes, reads `game`, or
// knows a range from a schedule.

import { FLAG_SCOPE, adConsole, stripControlSyntax } from "./aura-buff.js";
import {
    foundryEvaluator, rollDataFor, substitute as foundrySubstitute, suggestPath, survivingPaths,
} from "./roll-eval.js";

/**
 * Both fields a PF1 change can carry a number in. `counterData` below negates both, so both have
 * always been real — but only `formula` was ever resolved, which meant an `@path` sitting in
 * `value` was handed to the recipient intact and computed against THEM.
 */
const NUMERIC_FIELDS = ["formula", "value"];

/**
 * Resolve `@path` references in an item's changes against a specific actor, producing a plain data
 * object suitable for creating on somebody else. This is what makes a granted copy carry the
 * HOST's numbers rather than recomputing against the recipient.
 *
 * Substitution is PER REFERENCE, not per field. That distinction is the whole bug this function
 * used to have: a field was substituted, and then the entire result was thrown away if any one `@`
 * had survived. One typo'd path — `@abilties.wis.mod` for `@abilities.wis.mod` — therefore dragged
 * every other reference sharing its formula back to the recipient, and the sheet showed a number
 * that was wrong but perfectly plausible.
 *
 * The rule, in order:
 *
 *   1. Substitute against the item's roll data, filling in every path the host can satisfy.
 *   2. Keep that text. `1d6 + @wis` becomes `1d6 + 4`, which still rolls on the recipient's sheet
 *      and no longer depends on their Wisdom.
 *   3. A path the host could NOT satisfy stays written exactly as it was — never replaced with 0,
 *      because a formula we cannot resolve is better handed over intact than silently zeroed. That
 *      leftover is the one thing that still follows the recipient, and the one case
 *      `unresolvedChanges` reports.
 *   4. Collapse to a plain number when the whole field resolved — cosmetic only, since PF1
 *      evaluates the text either way.
 *
 * @param {object} [opts]
 * @param {Function} [opts.evaluator] substitution + optional collapse. Overridable so
 *   unit-harness.mjs can test this file's logic with no Foundry globals installed at all.
 * @param {Function} [opts.substitute] substitution alone, same reason.
 * @param {object} [opts.rollData] precomputed, when a caller already has it for this item.
 */
export function resolveFormulas(item, ownerActor, {
    evaluator = foundryEvaluator, substitute = foundrySubstitute, rollData,
} = {}) {
    if (item.type !== "buff") return item.toObject();
    // toObject() already returns a fresh deep clone of the source data, so duplicating it again
    // was cloning the clone — pure waste on every granted copy.
    const data = item.toObject();
    const changes = data.system?.changes || [];
    // Computed once per call, not once per change: on a PF1 actor getRollData() is a real
    // derivation, and a buff with eight changes would otherwise pay for it eight times.
    const rd = rollData ?? rollDataFor(item, ownerActor);

    for (const change of changes) {
        for (const field of NUMERIC_FIELDS) {
            const raw = change[field];
            if (typeof raw !== "string" || !raw.includes("@")) continue;

            const { ok, value, text } = evaluator(raw, rd);
            if (ok) { change[field] = String(value); continue; }

            // Not collapsible — which says nothing about whether the substitution worked. Keep it
            // either way: every path the host could resolve is now baked in, and any that survived
            // is written exactly as it arrived, so this can only ever move a field further away
            // from the recipient. A field where NOTHING resolved is written back unchanged.
            change[field] = String(text ?? substitute(raw, rd));
        }
    }

    // Log a formatted string, never the `changes` array itself — a logged object reference
    // keeps the whole graph alive in DevTools for the rest of the session.
    adConsole(`resolveFormulas: ${item.name} (${changes.length} changes)`);

    return data;
}

/**
 * The `@path` references on this buff that will NOT carry the host's numbers — the ones still
 * standing once substitution has had its go. PF1 computes those against whoever ends up holding the
 * copy, which is the one failure here that produces a plausible wrong answer instead of an obvious
 * one, so it is the one the picker says out loud.
 *
 * Reported per REFERENCE, not per field, because that is now the granularity resolveFormulas works
 * at: a formula can be half baked into the host's numbers and half still following the recipient,
 * and "1 formula is wrong" would describe that badly.
 *
 * Exactly matches what resolveFormulas leaves standing, and that is not a coincidence: both ask the
 * same question of the same substitution. An earlier version asked a cheaper question here than
 * the one the write path asked, and the two quietly disagreed about dice.
 *
 * Takes precomputed roll data and never clones the item, so a caller can run it over a whole list
 * cheaply — the picker asks this for every buff it draws.
 *
 * @returns {Array<{field: string, target: string, formula: string, resolved: string,
 *   paths: string[], suggestions: Object<string, string>}>} one entry per affected field;
 *   `suggestions` maps a surviving path to a near-miss correction where one is close enough.
 */
export function unresolvedChanges(item, rollData, { substitute = foundrySubstitute } = {}) {
    const out = [];
    const rd = rollData ?? {};
    for (const change of (item?.system?.changes ?? [])) {
        for (const field of NUMERIC_FIELDS) {
            const raw = change[field];
            if (typeof raw !== "string" || !raw.includes("@")) continue;
            // Substitution only — which references survive is the whole question, and collapsing to
            // a number as well would cost a roll construction per change on every render to learn
            // nothing more.
            const resolved = String(substitute(raw, rd));
            const paths = survivingPaths(resolved);
            if (!paths.length) continue;

            const suggestions = {};
            for (const p of paths) {
                const hint = suggestPath(p, rd);
                if (hint && hint !== p) suggestions[p] = hint;
            }
            // `target` rides along so a warning can name the change a reader has to go and find —
            // "mhp" is how it is labelled on the sheet, and a buff may well have several.
            out.push({ field, target: change.target ?? "", formula: raw, resolved, paths, suggestions });
        }
    }
    return out;
}

/**
 * `unresolvedChanges` output as plain text, one line per surviving reference.
 *
 * Lives next to the function whose return value it describes, and is shared by both screens that
 * report this — the picker and the overview — because two hand-rolled wordings for the same finding
 * is how the two screens end up disagreeing about what is wrong with a buff.
 *
 * Plain text, not HTML: every caller puts it in a `title` attribute and escapes it on the way in.
 *
 * @returns {string} "" when nothing is unresolved, so a caller can test it directly.
 */
export function describeUnresolved(unresolved) {
    if (!unresolved?.length) return "";
    const lines = ["These references cannot be resolved from this host, so PF1 will compute them "
        + "from whoever receives the copy:"];
    for (const u of unresolved) {
        // The change's target is how it is labelled on the sheet ("mhp"), and a buff may well have
        // several — without it the reader is told a path is wrong but not where to go and fix it.
        const where = u.target ? `${u.target}.${u.field}` : u.field;
        for (const p of u.paths) {
            const hint = u.suggestions?.[p];
            lines.push(`  • ${where}: ${p}${hint ? `  — did you mean ${hint} ?` : ""}`);
        }
    }
    return lines.join("\n");
}

/**
 * The copy a recipient receives. Identical for every recipient of a given host buff, which is
 * why the reconciler builds it once per buff per pass rather than once per pair.
 *
 * `lean` swaps the host's verbatim HTML description — the bulk of the socket payload — for a
 * one-line note naming the source. The name is baked in at grant time, so a later rename goes
 * stale until the copy is re-granted.
 */
export function grantData(hostBuff, hostActor, hostToken, range, { lean = false, evaluator, substitute, rollData } = {}) {
    const data = resolveFormulas(hostBuff, hostActor, { evaluator, substitute, rollData });
    delete data._id;
    data.system.active = true;
    if (lean) {
        // Token name is what the recipient sees on the canvas; actor name is the fallback for a
        // token that has none.
        const who = hostToken.name || hostActor.name || "an aura";
        data.system.description = { value: `<p><em>Granted by ${who}.</em></p>` };
    } else if (data.system.description) {
        data.system.description.value = stripControlSyntax(data.system.description.value);
    }
    data.flags = { [FLAG_SCOPE]: { link: {
        sourceTokenId: hostToken.id, sourceActorId: hostActor.id, range,
    } } };
    return data;
}

/**
 * The negating counter that lives on the host of an `onlyothers` buff. Every numeric value and
 * formula is wrapped as `-( … )` rather than sign-flipped, so an expression stays an expression.
 */
export function counterData(hostBuff, hostActor, counterName, { evaluator, substitute, rollData } = {}) {
    // Duplicate and resolve numeric values from the host buff
    const data = resolveFormulas(hostBuff, hostActor, { evaluator, substitute, rollData });

    // Negate numeric changes and wrap values/formulas as '-(...)'
    let changes = data.system?.changes || [];
    for (let ch of changes) {
        // Helper to wrap a value/formula into -( ... ) unless already wrapped
        let wrapNeg = (val) => {
            if (typeof val !== 'string') val = String(val);
            let trimmed = val.trim();
            if (/^\-\(.+\)$/.test(trimmed)) return trimmed; // already -(...)
            return `-(${trimmed})`;
        };

        if (ch.hasOwnProperty('value')) {
            let n = Number(ch.value);
            if (!isNaN(n)) {
                // Keep sign inversion but wrap: e.g. -(2) or -(-2)
                ch.value = `-(${String(n)})`;
            } else if (typeof ch.value === 'string') {
                ch.value = wrapNeg(ch.value);
            }
        }

        if (ch.hasOwnProperty('formula')) {
            let f = Number(ch.formula);
            if (!isNaN(f)) {
                ch.formula = `-(${String(f)})`;
            } else if (typeof ch.formula === 'string') {
                ch.formula = wrapNeg(ch.formula);
            }
        }
    }

    delete data._id;
    data.name = counterName;
    data.system = data.system || {};
    data.system.active = true;
    // Counters get the control-syntax cleanup but never the "Granted by" line — nothing granted
    // this; it is the host cancelling its own buff, on the host's own sheet.
    if (data.system.description) {
        data.system.description.value = stripControlSyntax(data.system.description.value);
    }
    // Replace (do NOT merge) our namespace: the resolved data was cloned from the host buff and
    // still carries its `eligibleActors` schedule. If we kept it, the reconciler would treat the
    // counter as a host buff and distribute it to targets — cancelling the buff for everyone.
    // Counters only ever live on the host, identified solely by `counterOf`.
    data.flags = data.flags || {};
    data.flags[FLAG_SCOPE] = { counterOf: hostBuff.id };
    // Place in the same sort position as the original buff when possible
    if (typeof hostBuff.sort !== 'undefined') data.sort = hostBuff.sort;

    return data;
}
