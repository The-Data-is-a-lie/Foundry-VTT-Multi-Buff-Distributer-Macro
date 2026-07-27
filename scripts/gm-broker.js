// =====================================================
// GM BROKER — "run this on a GM client, and tell me what happened"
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
// FAILURE IS REPORTED, NOT SWALLOWED. The old request() returned {ok:true} unconditionally —
// including when no GM was connected and nothing had happened at all. Under a model where any
// player can put a buff on anyone, every cross-actor write needs a GM client, so "no GM
// connected" has to be visible rather than silent. request() therefore rejects on a handler
// throw, on timeout, and immediately when there is no GM to serve it.
//
// Hand-rolled rather than socketlib: that would become a hard `relationships.requires` every
// player has to install, plus a load-order dependency on socketlib.ready, to provide one
// request/response pattern over four actions.
//
// Protocol on the module's own channel:
//   { t:"req", rid, action, data, from }   served only by the client where servesRequests()
//   { t:"res", rid, to, ok, result|error } ignored unless `to` is us

/** Thrown (as `error.name`) when a request cannot be served because no GM is connected. */
export const NO_ACTIVE_GM = "NoActiveGM";

export function createBroker({ channel, handlers, timeoutMs = 10_000 }) {
    let onMessage = null;
    /** rid -> { resolve, reject, timer } for requests we are waiting on. */
    const pending = new Map();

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

    function fail(name, message) {
        const e = new Error(message);
        e.name = name;
        return e;
    }

    /**
     * Ask for `action` to be performed on a GM client, and resolve with what it returned.
     *
     * On the serving GM the handler is invoked directly — one code path, no round trip. Anyone
     * else emits and awaits the answering `res` message, so a player's caller sees the GM's
     * authoritative result rather than an optimistic guess about it.
     */
    async function request(action, data = {}) {
        const handler = handlers[action];
        if (!handler) throw fail("UnknownAction", `unknown broker action "${action}"`);

        if (servesRequests()) return handler(data, { from: game.user.id, local: true });

        if (!anyGmOnline()) {
            throw fail(NO_ACTIVE_GM, `no GM is connected, so "${action}" cannot be performed`);
        }

        const rid = foundry.utils.randomID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(rid);
                reject(fail("Timeout", `no GM answered "${action}" within ${timeoutMs}ms`));
            }, timeoutMs);
            pending.set(rid, { resolve, reject, timer });
            game.socket.emit(channel, { t: "req", rid, action, data, from: game.user.id });
        });
    }

    function settle(rid, ok, payload) {
        const p = pending.get(rid);
        if (!p) return;                      // already timed out, or never ours
        pending.delete(rid);
        clearTimeout(p.timer);
        if (ok) p.resolve(payload);
        else p.reject(fail(payload?.name || "BrokerError", payload?.message || "GM-side action failed"));
    }

    async function serve(msg) {
        const handler = handlers[msg.action];
        const reply = (ok, body) =>
            game.socket.emit(channel, { t: "res", rid: msg.rid, to: msg.from, ok, ...body });

        if (!handler) return reply(false, { error: { name: "UnknownAction", message: `unknown action "${msg.action}"` } });
        try {
            const result = await handler(msg.data ?? {}, { from: msg.from, local: false });
            reply(true, { result });
        } catch (e) {
            console.warn(`BUFF DISTRIBUTOR | broker action "${msg.action}" failed`, e);
            // Error objects do not survive the socket, so send the two fields that matter.
            reply(false, { error: { name: e?.name ?? "Error", message: e?.message ?? String(e) } });
        }
    }

    function activate() {
        if (onMessage) return;
        onMessage = (msg) => {
            if (!msg?.t) return;
            // A request: exactly one client answers it, and it is never the sender's own echo.
            if (msg.t === "req") {
                if (!msg.action || !servesRequests()) return;
                return serve(msg);
            }
            // A response: only the client that asked cares.
            if (msg.t === "res" && msg.to === game.user.id) {
                settle(msg.rid, msg.ok === true, msg.ok === true ? msg.result : msg.error);
            }
        };
        game.socket.on(channel, onMessage);
    }

    function deactivate() {
        if (onMessage) {
            try { game.socket.off(channel, onMessage); } catch (e) { /* never registered */ }
            onMessage = null;
        }
        // Anything still in flight can never be answered now — reject rather than leak a promise
        // that never settles.
        for (const [rid, p] of pending) {
            clearTimeout(p.timer);
            p.reject(fail("Deactivated", "the aura distributor was deactivated before the GM answered"));
            pending.delete(rid);
        }
    }

    return { activate, deactivate, request, servesRequests, get inFlight() { return pending.size; } };
}
