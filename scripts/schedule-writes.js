// =====================================================
// SCHEDULE WRITES — the one way a schedule reaches the world
// =====================================================
//
// Saving from the picker and revoking from the live-schedules panel are the same four-part
// sequence: write each changed schedule, check the world came back holding what was asked for,
// remove the copies the dropped recipients are still carrying, then run a reconcile pass.
//
// It used to be written out longhand in both places, and the two copies drifted — the picker
// checked the read-back, the panel discarded it. This file is that sequence, once, so a third
// caller cannot be written without the check.
//
// NOT AN AUTHORIZATION STEP. The GM client is the EXECUTOR, never an approver: Foundry does not
// let a player's client write to an actor they do not own, so cross-actor writes are relayed to
// the one designated GM and performed unconditionally. BROKER_ACTIONS.setSchedule contains no
// ownership check and does not look at who asked — anyone can put any buff on anyone, which is
// the whole point of the module. The read-back is that handler re-reading the item AFTER writing
// and returning what is now on disk: a receipt, not a verdict. What it catches is the buff that
// was deleted or renamed between opening the dialog and clicking save, an id pointing at an actor
// that no longer exists, or another client having written the same buff meanwhile.
//
// It reports; it never notifies. Callers word their own messages — the picker's phrasing needs
// recipient names it resolves locally, and the panel's does not.

import { request as brokerRequest, scheduleChanged as brokerScheduleChanged } from "./reconciler.js";
import { arraysEqualAsSet } from "./schedule-staging.js";

const msgOf = (e) => e?.message ?? String(e);

/**
 * Apply one batch of schedule intents and report what actually happened.
 *
 * @param {string} hostActorId the actor whose buffs carry the schedules.
 * @param {{setSchedule?: Array<{buffId: string, buffName: string, eligibleIds: string[]}>,
 *          unschedule?: Array<{buffName: string, actorId: string}>}} intents
 *        exactly the shape `createStaging().diff()` returns, so the picker hands its diff straight
 *        over. A revoke builds the same shape by hand: one setSchedule to an empty list, plus one
 *        unschedule per recipient.
 * @param {object} [opts]
 * @param {string} [opts.hostTokenId] the token to reconcile around, when the caller knows it.
 * @param {Function} [opts.request] transport override. FOR THE HARNESS ONLY: it is what lets the
 *        tests drive a throwing GM, a mismatched read-back and a no-GM world without a socket.
 * @param {Function} [opts.scheduleChanged] likewise.
 * @returns {Promise<{failures: number, saved: Array<{buffId: string, eligibleIds: string[]}>,
 *                    errors: Array<object>}>}
 *   `saved` is only the writes the world confirmed — the caller marks exactly those as the new
 *   on-disk state. Each error carries a `kind`: "save" (the request threw), "verify" (it returned
 *   something other than what was sent), "remove" (an unschedule threw) or "apply" (the reconcile
 *   pass threw).
 */
export async function applySchedule(hostActorId, intents, opts = {}) {
    const {
        hostTokenId = null,
        request = brokerRequest,
        scheduleChanged = brokerScheduleChanged,
    } = opts;

    const saved = [];
    const errors = [];

    // One failure does not abort the batch. Every remaining intent is still attempted and every
    // failure is reported, because a half-applied save that stops silently at the first problem is
    // exactly the state nobody can reason about afterwards.
    for (const { buffId, buffName, eligibleIds } of (intents?.setSchedule ?? [])) {
        let readBack;
        try {
            readBack = await request("setSchedule", { hostActorId, buffId, eligibleIds });
        } catch (e) {
            errors.push({ kind: "save", buffId, buffName, message: msgOf(e) });
            continue;
        }

        const got = readBack ?? [];
        if (arraysEqualAsSet(got, eligibleIds ?? [])) {
            saved.push({ buffId, eligibleIds });
        } else {
            errors.push({
                kind: "verify", buffId, buffName,
                sent: (eligibleIds ?? []).length, readBack: got.length,
            });
        }
    }

    for (const { buffName, actorId } of (intents?.unschedule ?? [])) {
        try {
            await request("unschedule", { hostActorId, buffName, actorId });
        } catch (e) {
            errors.push({ kind: "remove", buffName, actorId, message: msgOf(e) });
        }
    }

    // Unconditional, even when the diff was empty — the picker has always behaved this way, and it
    // is what makes Save double as "re-apply now" when a session has drifted.
    try {
        await scheduleChanged(hostTokenId ? { hostTokenId } : {});
    } catch (e) {
        errors.push({ kind: "apply", message: msgOf(e) });
    }

    return { failures: errors.length, saved, errors };
}
