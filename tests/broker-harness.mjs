// Harness for scripts/gm-broker.js — the request/response layer between a player and the GM.
//
// The interesting behaviour only exists with TWO clients, so this builds two: a GM and a player,
// each with its own `game`, wired to a shared socket bus. Delivering a message swaps
// `globalThis.game` to the receiving client's for the whole duration of its handler, which is
// what "this code is running on the GM's machine" actually means.
//
// What is being pinned down here is the thing the macro version got wrong: it returned
// {ok:true} whether or not anything happened, including when no GM was connected at all.
//
// Run:  node tests/broker-harness.mjs
import { installFoundryMocks, realConsole } from "./mock-foundry.mjs";
import { createBroker, NO_ACTIVE_GM } from "../scripts/gm-broker.js";

installFoundryMocks();          // for foundry.utils.randomID; `game` is replaced per client below

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; realConsole.log(`  ✅ ${msg}`); }
  else { fail++; realConsole.log(`  ❌ ${msg}`); }
}
async function rejectsWith(name, promise, msg) {
  try { await promise; assert(false, `${msg} — but it resolved`); }
  catch (e) { assert(e.name === name, `${msg} (got ${e.name}: ${e.message})`); }
}

const CHANNEL = "module.pf1-aura-distributor";

// ---------- a socket bus two clients can share ----------
function makeBus() {
  const listeners = [];   // { clientId, game, channel, fn }
  let delivered = 0;

  // Keep `globalThis.game` pointed at the RECEIVING client for the whole handler, including
  // across its awaits — otherwise the GM would emit its reply as the player.
  async function deliver(l, msg) {
    const prev = globalThis.game;
    globalThis.game = l.game;
    try { await l.fn(msg); }
    catch (e) { realConsole.error("delivery threw", e); }
    finally { globalThis.game = prev; }
  }

  return {
    get delivered() { return delivered; },
    resetCount() { delivered = 0; },
    socketFor(clientId, gameRef) {
      return {
        on(channel, fn) { listeners.push({ clientId, game: gameRef(), channel, fn }); },
        off(channel, fn) {
          const i = listeners.findIndex(l => l.fn === fn);
          if (i >= 0) listeners.splice(i, 1);
        },
        emit(channel, msg) {
          delivered++;
          // Foundry never echoes a message back to its sender.
          for (const l of [...listeners]) {
            if (l.clientId === clientId || l.channel !== channel) continue;
            deliver(l, structuredClone(msg));
          }
        },
      };
    },
  };
}

// ---------- clients ----------
// One shared user list, so every client agrees on who is connected and who is the active GM.
function makeWorld(users) {
  const bus = makeBus();
  const list = Object.defineProperties([...users], {
    get: { value(id) { return this.find(u => u.id === id); } },
    activeGM: { get() { return this.find(u => u.isGM && u.active) ?? null; } },
  });

  const clients = {};
  for (const u of users) {
    const client = {
      id: u.id,
      game: {
        // `isSelf` is per-client: every client sees the same users, but only one of them is "me".
        get users() {
          return Object.defineProperties(
            list.map(o => ({ ...o, isSelf: o.id === u.id })),
            {
              get: { value(id) { return this.find(x => x.id === id); } },
              activeGM: { get() { return this.find(x => x.isGM && x.active) ?? null; } },
            }
          );
        },
        user: { id: u.id, isGM: u.isGM },
        socket: null,
      },
    };
    client.game.socket = bus.socketFor(u.id, () => client.game);
    clients[u.id] = client;
  }
  return { bus, clients };
}

/** Run `fn` as if we were sitting at `client`'s keyboard. */
async function at(client, fn) {
  const prev = globalThis.game;
  globalThis.game = client.game;
  try { return await fn(); } finally { globalThis.game = prev; }
}

const handlers = {
  async echo(data, ctx) { return { got: data, servedBy: game.user.id, local: ctx.local, from: ctx.from }; },
  async boom() { const e = new Error("handler exploded"); e.name = "Kaboom"; throw e; },
  async never() { return new Promise(() => {}); },
};

// =====================================================================
async function run() {
  const GM = { id: "gm1", isGM: true, active: true, name: "GM" };
  const P = { id: "p1", isGM: false, active: true, name: "Player" };

  realConsole.log("\nA) The serving GM short-circuits: no socket traffic, handler's value returned");
  {
    const { bus, clients } = makeWorld([GM, P]);
    const gmBroker = createBroker({ channel: CHANNEL, handlers });
    await at(clients.gm1, () => gmBroker.activate());
    bus.resetCount();

    const res = await at(clients.gm1, () => gmBroker.request("echo", { n: 1 }));
    assert(res.servedBy === "gm1", `the GM ran it itself (got ${res.servedBy})`);
    assert(res.local === true, "the handler was told it was a local call");
    assert(bus.delivered === 0, `nothing crossed the socket (got ${bus.delivered} emits)`);
    await at(clients.gm1, () => gmBroker.deactivate());
  }

  realConsole.log("\nB) A player's request is served by the GM and resolves with the GM's result");
  {
    const { clients } = makeWorld([GM, P]);
    const gmBroker = createBroker({ channel: CHANNEL, handlers });
    const playerBroker = createBroker({ channel: CHANNEL, handlers });
    await at(clients.gm1, () => gmBroker.activate());
    await at(clients.p1, () => playerBroker.activate());

    const res = await at(clients.p1, () => playerBroker.request("echo", { n: 7 }));
    assert(res.servedBy === "gm1", `the GM executed it, not the player (got ${res.servedBy})`);
    assert(res.local === false, "the handler knows it came in over the wire");
    assert(res.from === "p1", `the GM knows who asked (got ${res.from})`);
    assert(res.got.n === 7, "the payload arrived intact");
    assert(playerBroker.inFlight === 0, `nothing is left pending (got ${playerBroker.inFlight})`);
  }

  realConsole.log("\nC) A GM-side failure REJECTS on the player, carrying the real error");
  {
    const { clients } = makeWorld([GM, P]);
    const gmBroker = createBroker({ channel: CHANNEL, handlers });
    const playerBroker = createBroker({ channel: CHANNEL, handlers });
    await at(clients.gm1, () => gmBroker.activate());
    await at(clients.p1, () => playerBroker.activate());

    await rejectsWith("Kaboom", at(clients.p1, () => playerBroker.request("boom", {})),
      "the handler's own error name and message reach the caller");
    assert(playerBroker.inFlight === 0, "a rejected request stops being pending");
  }

  realConsole.log("\nD) No GM connected: rejects immediately, instead of claiming success");
  {
    // The exact case the macro version reported as {ok:true} while nothing happened at all.
    const { bus, clients } = makeWorld([{ ...GM, active: false }, P]);
    const playerBroker = createBroker({ channel: CHANNEL, handlers });
    await at(clients.p1, () => playerBroker.activate());
    bus.resetCount();

    await rejectsWith(NO_ACTIVE_GM, at(clients.p1, () => playerBroker.request("echo", {})),
      "a request with no GM online rejects as NoActiveGM");
    assert(bus.delivered === 0, `and nothing was emitted into the void (got ${bus.delivered})`);
  }

  realConsole.log("\nE) A GM that never answers times out rather than hanging forever");
  {
    const { clients } = makeWorld([GM, P]);
    const gmBroker = createBroker({ channel: CHANNEL, handlers });
    const playerBroker = createBroker({ channel: CHANNEL, handlers, timeoutMs: 40 });
    await at(clients.gm1, () => gmBroker.activate());
    await at(clients.p1, () => playerBroker.activate());

    await rejectsWith("Timeout", at(clients.p1, () => playerBroker.request("never", {})),
      "an unanswered request rejects on the timeout");
    assert(playerBroker.inFlight === 0, "and is cleared from the pending map");
  }

  realConsole.log("\nF) Two GMs connected: exactly ONE of them serves the request");
  {
    // `if (game.user.isGM)` was true on both, so both used to execute — the three-GMs
    // double-write. Election on activeGM is what makes this deterministic.
    const GM2 = { id: "gm2", isGM: true, active: true, name: "GM Two" };
    const { clients } = makeWorld([GM, GM2, P]);
    let served = 0;
    const counting = { async tally() { served++; return { served }; } };
    const b1 = createBroker({ channel: CHANNEL, handlers: counting });
    const b2 = createBroker({ channel: CHANNEL, handlers: counting });
    const bp = createBroker({ channel: CHANNEL, handlers: counting });
    await at(clients.gm1, () => b1.activate());
    await at(clients.gm2, () => b2.activate());
    await at(clients.p1, () => bp.activate());

    assert(await at(clients.gm1, () => b1.servesRequests()) === true, "the first active GM serves");
    assert(await at(clients.gm2, () => b2.servesRequests()) === false, "the second active GM does not");

    await at(clients.p1, () => bp.request("tally", {}));
    assert(served === 1, `the action ran exactly once across both GMs (got ${served})`);
  }

  realConsole.log("\nG) A response addressed to somebody else is ignored");
  {
    const P2 = { id: "p2", isGM: false, active: true, name: "Other Player" };
    const { clients } = makeWorld([GM, P, P2]);
    const gmBroker = createBroker({ channel: CHANNEL, handlers });
    const playerBroker = createBroker({ channel: CHANNEL, handlers, timeoutMs: 40 });
    const otherBroker = createBroker({ channel: CHANNEL, handlers, timeoutMs: 40 });
    await at(clients.gm1, () => gmBroker.activate());
    await at(clients.p1, () => playerBroker.activate());
    await at(clients.p2, () => otherBroker.activate());

    // p1 asks; p2 sees the reply go past on the shared channel and must not consume it.
    const answer = at(clients.p1, () => playerBroker.request("echo", { n: 3 }));
    const res = await answer;
    assert(res.got.n === 3, "the asking client got its answer");
    assert(otherBroker.inFlight === 0, "the bystander never had anything pending to consume");
  }

  realConsole.log("\nH) deactivate() rejects anything still in flight rather than leaking it");
  {
    const { clients } = makeWorld([GM, P]);
    const gmBroker = createBroker({ channel: CHANNEL, handlers });
    const playerBroker = createBroker({ channel: CHANNEL, handlers, timeoutMs: 5_000 });
    await at(clients.gm1, () => gmBroker.activate());
    await at(clients.p1, () => playerBroker.activate());

    const inflight = at(clients.p1, () => playerBroker.request("never", {}));
    await at(clients.p1, () => playerBroker.deactivate());
    await rejectsWith("Deactivated", inflight, "a pending request rejects on deactivate");
  }

  realConsole.log(`\n${"=".repeat(48)}\nRESULT: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}
run().catch(e => { realConsole.error("Broker harness crashed:", e); process.exit(2); });
