// =====================================================
// GM BROKER — "run this on a GM client"
// =====================================================
//
// Foundry only lets a GM mutate an actor somebody else owns, so every cross-actor write in this
// module has to end up on a GM's machine. This file is the seam for WHO EXECUTES: the local
// client when it is the serving GM, a remote client otherwise. Both paths existed before,
// tangled together in one function that ran the work locally AND emitted it — so with a player
// and a GM connected the write happened twice, which is the structural cause of the duplicate
// creations that a scatter of `if (!game.user.isGM) return` guards existed to paper over.
//
// The vocabulary is INTENTS, not document operations. "setSchedule" crosses the wire;
// "createItems" does not, because every caller of it is already GM-side.
//
// Hand-rolled rather than socketlib: that would become a hard `relationships.requires` every
// player has to install, plus a load-order dependency on socketlib.ready, to provide one
// request/response pattern over four actions.

/**
 * @param {object}  opts
 * @param {string}  opts.channel   socket channel, e.g. "module.pf1-aura-distributor"
 * @param {object}  opts.handlers  action name -> async (data, ctx) => result
 * @returns {{activate: Function, deactivate: Function, request: Function, servesRequests: Function}}
 */
export function createBroker({ channel, handlers }) {
    let onMessage = null;

    /**
     * Is THIS client the one that executes? Core designates exactly one active GM, which is what
     * stops three logged-in GMs from each performing the same write. `activeGM` is v12+; the
     * fallback is the same rule core uses, computed by hand.
     */
    function servesRequests() {
        const designated = game.users.activeGM;
        if (designated) return designated.isSelf === true;
        const gms = game.users.filter(u => u.isGM && u.active).sort((a, b) => a.id.localeCompare(b.id));
        return gms.length > 0 && gms[0].id === game.user.id;
    }

    function anyGmOnline() {
        return game.users.some(u => u.isGM && u.active);
    }

    /**
     * Ask for `action` to be performed on a GM client.
     *
     * On the serving GM this invokes the handler directly and resolves with its return value —
     * one code path, no round trip. Everyone else emits and gets the same fire-and-forget
     * {ok:true} the macro version returned; the next commit turns that into a real ack.
     */
    async function request(action, data = {}) {
        const handler = handlers[action];
        if (!handler) throw new Error(`AURA DISTRIBUTOR | unknown broker action "${action}"`);

        if (servesRequests()) {
            const result = await handler(data, { from: game.user.id, local: true });
            return { ok: true, result };
        }

        if (!anyGmOnline()) {
            // Still fire-and-forget at this commit, but say so rather than claiming success.
            console.warn(`AURA DISTRIBUTOR | no GM connected; "${action}" cannot be performed`);
            return { ok: false, error: "NoActiveGM" };
        }

        game.socket.emit(channel, { t: "req", action, data, from: game.user.id });
        return { ok: true };
    }

    function activate() {
        if (onMessage) return;
        onMessage = async (msg) => {
            if (msg?.t !== "req" || !msg.action) return;
            if (!servesRequests()) return;              // exactly one client executes
            const handler = handlers[msg.action];
            if (!handler) return;
            try {
                await handler(msg.data ?? {}, { from: msg.from, local: false });
            } catch (e) {
                console.warn(`AURA DISTRIBUTOR | broker action "${msg.action}" failed`, e);
            }
        };
        game.socket.on(channel, onMessage);
    }

    function deactivate() {
        if (!onMessage) return;
        try { game.socket.off(channel, onMessage); } catch (e) { /* never registered */ }
        onMessage = null;
    }

    return { activate, deactivate, request, servesRequests };
}
