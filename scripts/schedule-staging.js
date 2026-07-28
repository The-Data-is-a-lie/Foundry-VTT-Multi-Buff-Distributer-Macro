// =====================================================
// SCHEDULE STAGING — what the picker has staged, versus what is on disk
// =====================================================
//
// Two maps of buffId -> Set(actorId) and the arithmetic between them. STAGED is what the user has
// clicked into place this dialog session; ORIGINAL is what a `setSchedule` last confirmed onto the
// buff's `eligibleActors` flag. Everything the picker needs from that arithmetic — the tri-state
// checkbox, the bulk on/off toggle, the save diff — comes from here.
//
// Nothing in this file touches `game`, `canvas`, `ui` or `Dialog`, which is the whole point: the
// logic that decides WHICH DOCUMENTS GET WRITTEN used to live inside a 600-line Dialog closure
// where no test could reach it. The picker still decides *when* to save and *what to tell the
// user*; this file only knows *what changed*. It emits broker intents as plain data and lets the
// picker await them, because "did the GM's read-back match" is a property of the round trip, not
// of what should be saved.
//
// There used to be a third structure — `removedPairs`, an array appended to whenever a checkbox
// or the Remove Target button fired, and never reconciled against later edits. Toggle a buff off
// and back on for the same actor before saving and the pair stayed queued, so the save would
// `setSchedule` INCLUDING that actor and then immediately `unschedule` the copy it had just asked
// for. The reconcile that follows normally repaired it, but it was a redundant delete/re-grant
// that could land inside the engine's flip debounce. diff() derives removals as
// `original \ staged` on every call instead, so a net-zero edit produces no intents at all and
// the bug is not representable rather than merely fixed.

import { eligibleOf } from "./aura-buff.js";

/**
 * Order-independent, duplicate-tolerant array equality. Exported because the picker needs the
 * identical comparison for the GM's read-back check, and two spellings of "same set of ids" is
 * exactly the kind of drift this module exists to stop.
 */
export function arraysEqualAsSet(a, b) {
    const A = new Set(a);
    const B = new Set(b);
    if (A.size !== B.size) return false;
    for (const x of A) if (!B.has(x)) return false;
    return true;
}

/**
 * @param {Item[]} hostBuffs every buff on the host that could be distributed — the same list the
 *   picker renders. Their persisted `eligibleActors` seeds both the staged and the on-disk state.
 */
export function createStaging(hostBuffs) {
    // Held so diff() can name a buff at save time. `unschedule` keys on NAME rather than id
    // (it matches granted copies by name across every token of the recipient actor), so the
    // intent cannot be built from ids alone.
    const itemById = new Map(hostBuffs.map(b => [b.id, b]));

    const staged = new Map();
    const original = new Map();
    for (const b of hostBuffs) {
        const ids = eligibleOf(b);
        staged.set(b.id, new Set(ids));
        original.set(b.id, new Set(ids));
    }

    function selectedBuffState(buffId, selectedIds) {
        const set = staged.get(buffId) ?? new Set();
        const some = selectedIds.some(id => set.has(id));
        // An empty selection is NOT "all" — otherwise a row with nobody selected renders checked.
        const all = selectedIds.length > 0 && selectedIds.every(id => set.has(id));
        return { some, all };
    }

    /**
     * Put a whole selection on or off one buff, in a direction the CALLER decides. The one place a
     * staged set is mutated.
     *
     * Separate from toggleForSelection because a bundle has to move as a unit: toggling each member
     * would let each one pick its own direction from its own state, so a bundle whose members start
     * out differently would scatter instead of converging. The bundle decides once, then sets.
     */
    function setForSelection(buffId, selectedIds, on) {
        if (!itemById.has(buffId)) return;
        const set = staged.get(buffId) ?? new Set();
        for (const id of selectedIds) {
            if (on) set.add(id); else set.delete(id);
        }
        staged.set(buffId, set);
    }

    return {
        /** The actors staged on one buff. A copy, so callers cannot mutate the internal set. */
        stagedIds(buffId) { return [...(staged.get(buffId) ?? [])]; },

        /**
         * Is this one actor staged on this one buff? Kept as its own member rather than folded
         * into selectedBuffState because the badge row asks it actors x buffs times per render,
         * and a map lookup reads better there than a tri-state call with a one-element array.
         */
        isStaged(buffId, actorId) { return (staged.get(buffId) ?? new Set()).has(actorId); },

        selectedBuffState,

        /**
         * The same tri-state for a bundle, over its distributable members. `all` only when EVERY
         * member is fully staged on the selection, so a bundle that has gained a member since it
         * was distributed reads as partial rather than done — which is exactly the signal that one
         * more click is needed.
         */
        selectedBundleState(memberIds, selectedIds) {
            const states = memberIds.map(id => selectedBuffState(id, selectedIds));
            return {
                some: states.some(s => s.some),
                all: states.length > 0 && states.every(s => s.all),
            };
        },

        setForSelection,

        /**
         * Bulk on/off for a whole selection. "All staged" flips everyone off; anything else —
         * including a PARTIAL selection — flips everyone on, which is what makes an indeterminate
         * checkbox resolve to "on" when clicked.
         */
        toggleForSelection(buffId, selectedIds) {
            const { all } = selectedBuffState(buffId, selectedIds);
            setForSelection(buffId, selectedIds, !all);
        },

        /** "Remove Target": one actor, off every host buff. */
        removeActorEverywhere(actorId) {
            for (const set of staged.values()) set.delete(actorId);
        },

        /** Every actor staged on anything, deduped — the scheduled-recipients dropdown. */
        stagedUnion() {
            const out = new Set();
            for (const set of staged.values()) for (const id of set) out.add(id);
            return [...out];
        },

        /**
         * The broker intents a save should send, computed fresh from the current staged/on-disk
         * state. Buffs whose schedule is unchanged appear in neither list — that matters because
         * the picker now lists EVERY distributable buff on the actor, and writing all of them
         * would stamp `eligibleActors: []` onto buffs that never had the flag, turning every buff
         * on the sheet into a host buff with an empty schedule.
         *
         * @returns {{setSchedule: Array, unschedule: Array}}
         */
        diff() {
            const setSchedule = [];
            const unschedule = [];
            for (const [buffId, stagedSet] of staged) {
                const originalSet = original.get(buffId) ?? new Set();
                if (arraysEqualAsSet(originalSet, stagedSet)) continue;
                const buffName = itemById.get(buffId)?.name;
                setSchedule.push({ buffId, buffName, eligibleIds: [...stagedSet] });
                // Anyone who was on disk and is no longer staged also needs their granted copy
                // taken back — clearing the schedule alone would leave the copy behind until the
                // next reconcile pass noticed.
                for (const id of originalSet) {
                    if (!stagedSet.has(id)) unschedule.push({ buffId, buffName, actorId: id });
                }
            }
            return { setSchedule, unschedule };
        },

        /**
         * Advance one buff's on-disk baseline, after its write has been verified against the GM's
         * read-back. Without this a second save with the dialog still open would re-send
         * everything the first save already persisted.
         */
        markSaved(buffId, eligibleIds) { original.set(buffId, new Set(eligibleIds)); },
    };
}
