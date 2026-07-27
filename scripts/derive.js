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

import { FLAG_SCOPE, adConsole, adError, stripControlSyntax } from "./aura-buff.js";

/**
 * Resolve `@path` references in change formulas against a specific actor, producing a plain data
 * object suitable for creating on somebody else. This is what makes a granted copy carry the
 * HOST's numbers rather than recomputing against the recipient.
 *
 * Anything that does not fully resolve, or that resolves to something outside a strict
 * arithmetic character set, is left exactly as written — a formula we cannot evaluate safely is
 * better handed over intact than silently zeroed.
 */
export function resolveFormulas(item, ownerActor) {
    if (item.type !== "buff") return item.toObject();
    // toObject() already returns a fresh deep clone of the source data, so duplicating it again
    // was cloning the clone — pure waste on every granted copy.
    let data = item.toObject();
    let changes = data.system?.changes || [];

    for (let c = 0; c < changes.length; c++) {
        let change = changes[c];

        // If there's a formula that references actor fields with @, try to
        // resolve those paths to concrete numbers and evaluate the expression.
        if (!change.formula || typeof change.formula !== 'string') continue;
        if (!change.formula.includes('@')) continue;

        let pathRegex = /@([\w.]+)/g;
        let unresolved = false;
        let replaced = change.formula.replace(pathRegex, (match, path) => {
            let parts = path.split('.');
            let cur = ownerActor?.system;
            for (let p of parts) {
                if (cur === undefined || cur === null) { unresolved = true; break; }
                cur = cur[p];
            }
            if (unresolved || cur === undefined || cur === null) {
                unresolved = true;
                return match; // leave token as-is so we can detect unresolved
            }
            return String(cur);
        });

        if (unresolved) continue;

        let expr = replaced.trim();
        // Only allow a safe character set (numbers, arithmetic, parentheses and whitespace)
        if (!/^[0-9+\-*/().\s]+$/.test(expr)) continue;

        try {
            // eslint-disable-next-line no-new-func
            let val = Function(`"use strict"; return (${expr});`)();
            if (typeof val === 'number' && isFinite(val)) {
                // Replace the formula with the concrete numeric result
                change.formula = String(val);
            }
        } catch (e) {
            // If evaluation fails, leave the formula alone
            adError("Failed to evaluate resolved formula:", expr, e);
        }
    }
    // Log a formatted string, never the `changes` array itself — a logged object reference
    // keeps the whole graph alive in DevTools for the rest of the session.
    adConsole(`resolveFormulas: ${item.name} (${changes.length} changes)`);

    return data;
}

/**
 * The copy a recipient receives. Identical for every recipient of a given host buff, which is
 * why the reconciler builds it once per buff per pass rather than once per pair.
 *
 * `lean` swaps the host's verbatim HTML description — the bulk of the socket payload — for a
 * one-line note naming the source. The name is baked in at grant time, so a later rename goes
 * stale until the copy is re-granted.
 */
export function grantData(hostBuff, hostActor, hostToken, range, { lean = false } = {}) {
    const data = resolveFormulas(hostBuff, hostActor);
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
export function counterData(hostBuff, hostActor, counterName) {
    // Duplicate and resolve numeric values from the host buff
    const data = resolveFormulas(hostBuff, hostActor);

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
