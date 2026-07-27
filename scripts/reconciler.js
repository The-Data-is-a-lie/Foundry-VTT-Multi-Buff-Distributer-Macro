// =====================================================
// AURA DISTRIBUTOR — ADD/SUBTRACT ENGINE
// Boundary hysteresis + per-pair debounce (no flapping at the aura edge);
// v13 moveToken hook (instant, settled coords) + GM-side audit backstop.
//
// NOTHING IN THIS FILE RUNS AT IMPORT TIME. Foundry imports a module's esmodules before the
// `init` hook, when `canvas.tokens` does not exist and settings must not yet be registered.
// Every side effect this engine used to perform on load — registering settings and hooks,
// seeding token positions, starting the audit timer, publishing the API — is now behind an
// exported function that main.js calls at the right point in the lifecycle. Keeping that
// invariant is also what makes the file importable into Node for the test harnesses.
// =====================================================

// ---- Anti-flap + audit tuning (safe to adjust) ----
// DEBUG gates all per-pass tracing. Leave it OFF in play: the hot loop can emit thousands of
// lines per second, and DevTools retains every logged object *by reference*, which blocks GC
// for the whole session (crbug 40582017) — a large part of why lag used to build up until a
// client reload. Errors below still log unconditionally.
const DEBUG = false;
const EPS = 1e-6;
const HYST_FT = 5;               // remove a ranged buff only after dist exceeds range + this
const FLAP_DEBOUNCE_MS = 600;    // min ms between flips of the same (apply|rm) pair
const AUDIT_ENABLED = true;
const AUDIT_INTERVAL_MS = 700;   // GM-side safety-sweep cadence

// The module id. Frozen: it is simultaneously the socket channel, the settings namespace and the
// install directory name, so changing it orphans every one of them.
export const MODULE_ID = "pf1-aura-distributor";

// Schedules, links and counters are stored under scope "world" and stay there PERMANENTLY.
// Migrating would mean walking every game.actors actor AND every scene.tokens[].actor on every
// scene — the unlinked ActorDelta actors, where the id collision documented below bites — which
// is a lot of exposure for a rename. Leaving it also means disabling the module leaves the old
// macros working against exactly the same data.
export const FLAG_SCOPE = "world";
let TA_SCOPE = FLAG_SCOPE;

// Foundry only relays socket messages on a channel some active package owns. A macro had no
// package id, so it had to borrow the system's channel and namespace its payload inside it —
// the reason for the old `system.pf1` + "pf1LinkedBuffsAura" envelope. The module owns
// `module.pf1-aura-distributor` outright (module.json declares `"socket": true`, without which
// Foundry silently refuses to relay it), so the envelope is gone and the payload is the message.
export const SOCKET_CHANNEL = `module.${MODULE_ID}`;

function adConsole(...args) { if (DEBUG) console.log("AURA DISTRIBUTOR |", ...args); }
// Errors always surface, regardless of DEBUG.
function adError(...args) { console.warn("AURA DISTRIBUTOR |", ...args); }

// ---------- "Lean copies" world setting ----------
// A granted copy carries a verbatim copy of the host's HTML description, which is the bulk of
// the socket payload (~772 B/copy, of which ~491 B is description). Turning this on replaces it
// with a one-line "Granted by <host>", cutting payload ~59% and telling the recipient the one
// thing the copy never used to say: where it came from.
//
// The registration used to be guarded by `game.settings.settings.has(...)` because re-running
// the macro would throw on a duplicate key. A module's esmodule is imported exactly once per
// client, so the guard has nothing left to protect against and is gone; a duplicate key now
// means a real bug (registerSettings called twice) and should throw.
export const SETTING_KEY = "leanCopies";
const MIGRATION_KEY = "migrationVersion";
const MIGRATION_VERSION = 1;

// Where the macro kept it: in the SYSTEM's namespace, because it had none of its own.
const LEGACY_SETTING_ID = "pf1.pf1AuraLeanCopies";

// Called from main.js inside `Hooks.once("init")` — the only moment Foundry accepts a
// registration. It lives here rather than in main.js because this file is the only consumer of
// the value, and because the harnesses can then exercise the real descriptor instead of a
// hand-copied one that could silently drift.
export function registerSettings() {
    game.settings.register(MODULE_ID, SETTING_KEY, {
        name: "Aura Distributor: lean buff copies",
        hint: "Replace the copied description on granted aura buffs with \"Granted by <host>\". "
            + "Cuts network traffic substantially. Existing copies are rebuilt when this changes.",
        scope: "world",
        config: true,
        type: Boolean,
        default: false,
        // Fires on EVERY client; rebuildGrantedCopies guards on isGM internally.
        // RETURN the promise — Foundry ignores it, but anything that awaits the settings write
        // (the API below, and the test harness) then waits for the rebuild instead of racing it.
        onChange: () => rebuildGrantedCopies()
            ?.catch(e => adError("rebuild after lean-copies change failed", e)),
    });

    // Not shown in the settings UI. Its only job is to make the migration below run once ever,
    // per world, rather than on every GM's every load.
    game.settings.register(MODULE_ID, MIGRATION_KEY, {
        scope: "world", config: false, type: Number, default: 0,
    });
}

/**
 * Carry the one setting the macro owned into the module's namespace. GM-only, once per world.
 *
 * The wrinkle: now that the macro no longer runs, nothing registers `pf1.pf1AuraLeanCopies`, so
 * `game.settings.get("pf1", …)` THROWS rather than returning the stored value. The persisted
 * record is still sitting in the world's settings store, so read it there instead.
 *
 * The stored default was false, so the only user-visible case is someone who had it switched on;
 * worst case if this fails is one checkbox to re-tick.
 */
export async function migrateSettings() {
    if (!game.user.isGM) return { migrated: false, reason: "not GM" };
    if (game.settings.get(MODULE_ID, MIGRATION_KEY) >= MIGRATION_VERSION) {
        return { migrated: false, reason: "already migrated" };
    }

    const legacy = readLegacySetting(LEGACY_SETTING_ID);
    let migrated = false;
    if (legacy !== undefined && !!legacy !== !!game.settings.get(MODULE_ID, SETTING_KEY)) {
        await game.settings.set(MODULE_ID, SETTING_KEY, !!legacy);
        migrated = true;
        console.log(`AURA DISTRIBUTOR | migrated ${LEGACY_SETTING_ID} = ${!!legacy} to ${MODULE_ID}.${SETTING_KEY}`);
    }
    await game.settings.set(MODULE_ID, MIGRATION_KEY, MIGRATION_VERSION);
    return { migrated, value: legacy };
}

// Read a persisted world setting whose key nobody registers any more. Returns undefined if the
// store is shaped differently than expected on this build — a failed migration must not stop
// the module from loading.
function readLegacySetting(id) {
    try {
        const store = game.settings.storage?.get("world");
        const rec = store?.getSetting?.(id) ?? store?.find?.(s => s.key === id);
        if (!rec) return undefined;
        const raw = rec.value;
        return typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (e) {
        adError("could not read the legacy setting", id, e);
        return undefined;
    }
}

function leanCopies() {
    try { return !!game.settings.get(MODULE_ID, SETTING_KEY); }
    catch (e) { return false; }
}

// `Aura Range: N` and the `onlyothers` marker are instructions to THIS engine, not information
// for whoever ends up holding the buff — a recipient reading "Aura Range: 60" on their own copy
// is being shown a config file. Strip them from everything we generate; never from a host buff,
// which is where getAuraRange and hasOnlyOthersFlag actually read them from.
function stripControlSyntax(html) {
    if (typeof html !== "string" || !html) return html;
    return html
        .replace(/Aura\s*Range\s*:\s*\d+/gi, "")
        .replace(/onlyothers/gi, "")
        .replace(/<p>(\s|<br\s*\/?>|&nbsp;)*<\/p>/gi, "")   // collapse blocks we just emptied
        .trim();
}

// Serialize all reconciliation / counter mutation so overlapping passes can't
// both pass the `alreadyHas` / `existing` guard and then each create a duplicate.
let _reconcileChain = Promise.resolve();
function runExclusive(fn) {
    _reconcileChain = _reconcileChain.then(fn, fn);
    return _reconcileChain;
}

// ---------- Reconcile coalescing ----------
// Every buff toggle, token move and schedule save used to enqueue its own FULL scene pass.
// Turning on 100 buffs therefore ran 100 identical sweeps, and during a busy fight the queue
// could grow faster than it drained — latency compounding until the client was reloaded.
//
// A pass reads live state at the moment it runs, so every request that arrives before the pass
// starts is satisfied by that one pass. Requests are therefore deferred by one macrotask and
// merged: 100 buff toggles firing in the same tick become ONE sweep and one batched write per
// recipient, instead of 100 sweeps and 2,900 writes.
//
// Callers still get "done" semantics — requestReconcile resolves when the pass they merged
// into has finished. Requests arriving while a pass is already running queue a fresh one behind
// it, since their change may post-date that pass's snapshot.
let _pendingReconcile = null;
function requestReconcile() {
    if (_pendingReconcile) return _pendingReconcile;
    _pendingReconcile = new Promise((resolve, reject) => {
        setTimeout(() => {
            _pendingReconcile = null;   // cleared before the work, so later changes get their own pass
            runExclusive(reconcileAll).then(resolve, reject);
        }, 0);
    });
    return _pendingReconcile;
}

// Resolves once all requested reconciliation has drained — including a pass still sitting in
// its coalescing window, which `_reconcileChain` alone would not cover.
async function reconcileIdle() {
    while (_pendingReconcile) await _pendingReconcile;
    await _reconcileChain;
}

// Centralized GM-side action handler so both local-GM calls and socket messages reuse the same logic
async function handleGmAuraAction(action, data) {
    // Resolve the operative actor. For UNLINKED tokens the granted copies live on the
    // token's synthetic ActorDelta actor, which shares the BASE actor's id — so
    // game.actors.get(actorId) returns the wrong (base) actor and deletes fail with
    // "Item <id> does not exist". Prefer the live token actor when a tokenId is given;
    // fall back to game.actors.get for host-actor actions (eligible/counter).
    const a = data.tokenId
        ? (canvas.tokens.get(data.tokenId)?.actor ?? game.actors.get(data.actorId || data.hostActorId))
        : game.actors.get(data.actorId || data.hostActorId);

    // Picker "unschedule / remove target": delete the granted copy from every token of
    // the given (recipient) actor. Iterates tokens so it reaches unlinked synthetic
    // actors, and matches by source so it only removes copies granted by this host.
    if (action === "deleteGrantedCopyForActor") {
        const { hostActorId, buffName, actorId } = data;
        for (let tok of canvas.tokens.placeables) {
            const ta = tok.actor;
            if (!ta || ta.id !== actorId) continue;
            const ids = ta.items
                .filter(i => i.type === "buff" && i.name === buffName && i.getFlag(TA_SCOPE, "link")?.sourceActorId === hostActorId)
                .map(i => i.id);
            if (ids.length) await ta.deleteEmbeddedDocuments("Item", ids);
        }
        return;
    }

    if (!a && action !== "scheduleChanged") return;

    // The reconciler suppresses per-write renders and refreshes once at the end of the pass
    // (see applyPlan). Other callers omit the flag and keep Foundry's default behaviour.
    const writeOpts = data.render === false ? { render: false } : {};

    if (action === "deleteItems" && a) {
        // Only delete ids actually present on the resolved actor — guards the
        // wrong-actor case AND double-delete races (both throw "Item does not exist").
        const present = (data.ids || []).filter(id => a.items.get(id));
        if (present.length) await a.deleteEmbeddedDocuments("Item", present, writeOpts);
    }

    if (action === "createItems" && a) {
        await a.createEmbeddedDocuments("Item", data.items, writeOpts);
    }

    if (action === "updateHostBuffEligible" && a) {
        const buff = a.items.get(data.buffId);
        if (buff) {
            await buff.setFlag(TA_SCOPE, "eligibleActors", data.eligibleIds);
        }
    }

        if (action === "ensureHostCounter" && a) {
            const buff = a.items.get(data.buffId);
            if (buff) await ensureHostCounterForOnlyOthers(buff);
        }

    if (action === "scheduleChanged") {
        await requestReconcile();
    }
}

// ---------- Parsing & Helpers ----------
function getAuraRange(item) {
    let text = (item.system?.description?.value || "").replace(/(<([^>]+)>)/gi, "");
    let m = text.match(/Aura\s*Range\s*:\s*(\d+)/i);
    return m ? Number(m[1]) : null;
}

function isHostActive(item) {
    return item.system?.active ?? false;
}

function getTrueCenter(token) {
    let doc = token.document ?? token;
    let gridSize = canvas.grid.size;
    return {
        x: doc.x + (doc.width * gridSize) / 2,
        y: doc.y + (doc.height * gridSize) / 2
    };
}

// Per-pair debounce so a token hovering at the aura edge can't flip the same buff
// on/off faster than FLAP_DEBOUNCE_MS. Records the time only on success, so it must
// be the LAST gate before an actual add/remove.
let __flipLock = new Map();
function canFlip(key) {
    let now = Date.now();
    let last = __flipLock.get(key) ?? 0;
    if (now - last < FLAP_DEBOUNCE_MS) return false;
    __flipLock.set(key, now);
    return true;
}


// ---------- Other only buff logic ----------
function hasOnlyOthersFlag(item) {
    const name = item.name || "";
    const desc = item.system?.description?.value || "";
    const text = (name + " " + desc).replace(/(<([^>]+)>)/gi, "").toLowerCase();
    return text.includes("onlyothers");
}

// Create or remove a counter buff on the host actor when a host buff marked
// 'onlyOthers' is activated/deactivated. The counter buff negates numeric
// changes so the host doesn't receive the effect while others do.
async function ensureHostCounterForOnlyOthers(hostBuff) {
    let hostActor = hostBuff.parent;
    if (!hostActor) return;

    // Counter management runs ONLY on the GM. Non-GM callers route here via the
    // "ensureHostCounter" gmExec action, which the GM's socket handler executes.
    // Without this guard the player's local pass AND the GM's socketed pass would
    // each create a counter (double-creation).
    if (!game.user.isGM) return;

    // Only operate for buffs that explicitly contain the marker
    if (!hasOnlyOthersFlag(hostBuff)) return;

    // Ensure we don't append multiple counter suffixes if the name already contains one
    let baseName = String(hostBuff.name || "").replace(/\s*\(Host Counter\)\s*$/i, '');
    let counterName = `${baseName} (Host Counter)`;
    adConsole(`ensureHostCounterForOnlyOthers: ${counterName} for ${hostActor.name}`);

    // Run the existing-check + create/delete inside the shared lock so two
    // near-simultaneous toggles can't both see "no existing counter" and each
    // create one (the classic double-counter race).
    return runExclusive(async () => {
    // Consider an existing counter if it has the explicit flag, or if a same-named item already exists
    let existing = hostActor.items.find(i => (i.getFlag(TA_SCOPE, 'counterOf') === hostBuff.id) || i.name === counterName);

    if (isHostActive(hostBuff)) {
        // Duplicate and resolve numeric values from the host buff
        let resolved = convertStatBuffsData(hostBuff, hostActor);

        // Negate numeric changes and wrap values/formulas as '-(...)'
        let changes = resolved.system?.changes || [];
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

        // `resolved` is already a private clone (convertStatBuffsData returns one, and the
        // negation loop above mutated it in place), so cloning it again bought nothing.
        let counterData = resolved;
        delete counterData._id;
        counterData.name = counterName;
        counterData.system = counterData.system || {};
        counterData.system.active = true;
        // Counters get the control-syntax cleanup but never the "Granted by" line — nothing
        // granted this; it is the host cancelling its own buff, on the host's own sheet.
        if (counterData.system.description) {
            counterData.system.description.value = stripControlSyntax(counterData.system.description.value);
        }
        // Replace (do NOT merge) our namespace: the resolved data was cloned from
        // the host buff and still carries its `eligibleActors` schedule. If we kept
        // it, the reconciler would treat the counter as a host buff and distribute
        // it to targets — cancelling the buff for everyone. Counters only ever live
        // on the host, identified solely by `counterOf`.
        counterData.flags = counterData.flags || {};
        counterData.flags[TA_SCOPE] = { counterOf: hostBuff.id };
        // Place in the same sort position as the original buff when possible
        if (typeof hostBuff.sort !== 'undefined') counterData.sort = hostBuff.sort;

        if (existing) {
            adConsole(`Ensuring counter exists: updating ${counterName} on ${hostActor.name}`);
            await hostActor.deleteEmbeddedDocuments("Item", [existing.id]);
            await hostActor.createEmbeddedDocuments("Item", [counterData]);
        } else {
            adConsole(`Creating counter ${counterName} on ${hostActor.name}`);
            await hostActor.createEmbeddedDocuments("Item", [counterData]);
        }
    } else {
        // Remove existing counter when host buff deactivates
        if (existing) {
            adConsole(`Removing counter ${counterName} from ${hostActor.name}`);
            await hostActor.deleteEmbeddedDocuments("Item", [existing.id]);
        }
    }
    });
}

// ---------- Turn Stat buffs -> numeric (for others) ----------
function convertStatBuffsData(item, ownerActor) {
// Convert any 'stat' style change values into concrete numeric values
// using the provided owner actor as the source of truth. Returns a
// duplicate data object suitable for creating/copying to another actor.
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
    adConsole(`convertStatBuffsData: ${item.name} (${changes.length} changes)`);

    return data;
}


// ---------- Host Buff State Tracking ----------
async function trackHostBuffs(item, change, options, userId) {
    // When you turn on/off buffs on the character sheet
    
    // Ensure it only works for one player to avoid duplicate processing (since all clients see item updates)
    if (userId !== game.user.id) return;

    // 1. Only care if it's a buff and the 'active' state changed
    if (item.type !== "buff" || !foundry.utils.hasProperty(change, "system.active")) return;

    // 2. Check if this item is actually a "Host Buff" (has our flags)
    const isHost = item.getFlag(TA_SCOPE, "eligibleActors");
    if (!isHost) return;

    const state = change.system.active ? "ACTIVATED" : "DEACTIVATED";
    adConsole(`Host Buff '${item.name}' ${state} on ${item.parent.name}. Reconciling scene...`);

    // Ensure host counter exists/removed on the GM. If we're not GM, ask GM to do it.
    try {
        if (game.user.isGM) await ensureHostCounterForOnlyOthers(item);
        else await request("ensureHostCounter", { hostActorId: item.parent.id, buffId: item.id });
    } catch (e) {
        adError('Error ensuring host counter for onlyOthers:', e);
    }

    // 3. Trigger reconciliation for all tokens on the map
    // We use the GM execution request you already built to keep it synced
    await scheduleChanged();
}


// =====================================================================
// RECONCILIATION:  snapshot  ->  computePlan  ->  applyPlan
//
// Deciding what should change and writing it used to be interleaved in one loop, which meant
// every (source, target, buff) triple re-read the scene, re-parsed the aura range, re-measured
// the distance and issued its OWN document write. Splitting them gives three things at once:
//   * every derived value is computed once per pass instead of once per triple
//   * writes batch into one call per actor — and since PF1 re-runs its O(n^2) applyChanges
//     after EVERY embedded-document write, collapsing 2900 writes into 29 is the single
//     largest win available here
//   * computePlan is pure, so it can be tested without a mock document database
// =====================================================================

// ---------- 1. Scene snapshot (all per-pass derived state lives here) ----------
function snapshotScene() {
    const placeables = canvas.tokens.placeables;
    const tokens = placeables.filter(t => t.actor);

    const tokenById = new Map();          // ALL placeables, matching canvas.tokens.get()
    for (const t of placeables) tokenById.set(t.id, t);

    const centers = new Map();            // tokenId -> {x, y}, one getTrueCenter per token
    const nameIndex = new Map();          // tokenId -> Map(itemName -> first item), mirrors .find()
    const hosts = [];                     // active, non-counter, scheduled host buffs
    // Seeded here and shared with the prune path, so a buff's description is regex-stripped
    // exactly once per pass rather than once here and again during pruning.
    const _range = new Map();             // buff.id -> parsed aura range

    for (const t of tokens) {
        centers.set(t.id, getTrueCenter(t));

        // ONE walk over this token's items per pass. The old code re-filtered every source
        // actor's items once per (target, source) pair — the reason ~900k item visits per tick.
        const names = new Map();
        const buffs = [];
        for (const i of t.actor.items) {
            if (!names.has(i.name)) names.set(i.name, i);   // first match wins, like items.find()
            if (i.type !== "buff" || !isHostActive(i)) continue;
            if (i.getFlag(TA_SCOPE, "counterOf")) continue;  // counters never distribute
            const eligible = i.getFlag(TA_SCOPE, "eligibleActors");
            if (!Array.isArray(eligible) || !eligible.length) continue;
            let range = _range.get(i.id);
            if (range === undefined) { range = getAuraRange(i); _range.set(i.id, range); }
            // eligibleSet makes the per-(buff, target) membership test O(1) instead of a linear
            // scan of the schedule; computePlan runs it tokens x buffs times per pass.
            buffs.push({ item: i, name: i.name, eligible, eligibleSet: new Set(eligible), range });
        }
        nameIndex.set(t.id, names);
        if (buffs.length) hosts.push({ token: t, actor: t.actor, buffs });
    }

    // Read once per pass, not once per copy — and it keeps the plan deterministic for the
    // whole pass even if someone flips the setting mid-flight.
    return { tokens, tokenById, centers, nameIndex, hosts, lean: leanCopies(),
             _dist: new Map(), _range, _data: new Map() };
}

// Distance depends on the token PAIR, not on the buff — so measure once per pair per pass
// rather than once per (pair, buff). Exact, not an approximation: the grid-aware
// measurement is still what decides every range check.
function pairDistance(snap, aId, bId) {
    const key = aId < bId ? `${aId}|${bId}` : `${bId}|${aId}`;
    let d = snap._dist.get(key);
    if (d === undefined) {
        const p1 = snap.centers.get(aId), p2 = snap.centers.get(bId);
        d = canvas.grid.measurePath ? canvas.grid.measurePath([p1, p2]).distance
                                    : canvas.grid.measureDistance(p1, p2);
        snap._dist.set(key, d);
    }
    return d;
}

// Aura Range means stripping the buff's full HTML description with a regex. Once per buff.
function auraRangeOf(snap, buff) {
    let r = snap._range.get(buff.id);
    if (r === undefined) { r = getAuraRange(buff); snap._range.set(buff.id, r); }
    return r;
}

// The granted copy is identical for every recipient of a given host buff, so build it once.
// This is what turns 2900 `new Function` formula compiles into one per buff.
function grantDataFor(snap, host, b) {
    let data = snap._data.get(b.item.id);
    if (data === undefined) {
        data = convertStatBuffsData(b.item, host.actor);
        delete data._id;
        data.system.active = true;
        // Memoised per buff per pass, so this runs once regardless of how many recipients.
        if (snap.lean) {
            // Token name is what the recipient sees on the canvas; actor name is the fallback
            // for a token that has none. Baked at grant time, so a later rename goes stale
            // until the copy is re-granted.
            const who = host.token.name || host.actor.name || "an aura";
            data.system.description = { value: `<p><em>Granted by ${who}.</em></p>` };
        } else if (data.system.description) {
            data.system.description.value = stripControlSyntax(data.system.description.value);
        }
        data.flags = { [TA_SCOPE]: { link: {
            sourceTokenId: host.token.id, sourceActorId: host.actor.id, range: b.range,
        } } };
        snap._data.set(b.item.id, data);
    }
    return data;
}

// ---------- 2. computePlan — pure: reads the snapshot, writes nothing ----------
// Returns { creates, deletes } keyed by TOKEN id (not actor id): unlinked tokens share their
// base actor's id, so the token is what identifies the synthetic ActorDelta actor to write to.
function computePlan(snap) {
    const creates = new Map();
    const deletes = new Map();
    const bucket = (map, token, init) => {
        let e = map.get(token.id);
        if (!e) { e = { tokenId: token.id, actorId: token.actor.id, ...init }; map.set(token.id, e); }
        return e;
    };

    for (const target of snap.tokens) {
        const actor = target.actor;

        // ---- SUBTRACT: granted copies that no longer belong ----
        // Single walk that both decides removals and records which names survive, so the ADD
        // phase below can honour "already has this buff" without a second scan.
        const removedIds = [];
        const survivingNames = new Set();
        for (const item of actor.items) {
            const link = item.getFlag(TA_SCOPE, "link");
            if (!link) { survivingNames.add(item.name); continue; }

            const sourceToken = snap.tokenById.get(link.sourceTokenId);
            const hostBuff = sourceToken ? snap.nameIndex.get(sourceToken.id)?.get(item.name) : undefined;

            let shouldRemove = false;
            let reason = "";
            if (!sourceToken || !hostBuff) {
                shouldRemove = true; reason = "source/host missing";
            } else if (!isHostActive(hostBuff)) {
                shouldRemove = true; reason = "host buff disabled";
            } else {
                const eligible = hostBuff.getFlag(TA_SCOPE, "eligibleActors") || [];
                if (!eligible.includes(actor.id)) {
                    shouldRemove = true; reason = "unscheduled";
                } else {
                    const range = auraRangeOf(snap, hostBuff);
                    // Hysteresis: only remove once clearly past the edge (range + HYST_FT),
                    // so micro-jitter at the boundary doesn't flap the buff on/off.
                    if (range !== null && range !== 0 &&
                        pairDistance(snap, sourceToken.id, target.id) > (range + HYST_FT - EPS)) {
                        shouldRemove = true; reason = "out of range";
                    }
                }
            }

            // Debounce only the distance-boundary flip; host-off / unscheduled /
            // source-missing removals stay immediate (authoritative state changes).
            if (shouldRemove && reason === "out of range" &&
                !canFlip(`rm:${link.sourceActorId}:${item.name}:${actor.id}`)) {
                shouldRemove = false;
            }

            if (shouldRemove) {
                adConsole(`SUBTRACTING: ${item.name} from ${actor.name} (${reason})`);
                removedIds.push(item.id);
            } else {
                survivingNames.add(item.name);
            }
        }
        if (removedIds.length) bucket(deletes, target, { ids: [] }).ids.push(...removedIds);

        // ---- ADD: scheduled buffs from every host whose aura reaches this token ----
        for (const host of snap.hosts) {
            for (const b of host.buffs) {
                if (!b.eligibleSet.has(actor.id)) continue;
                if (b.range !== null && b.range !== 0) {
                    // Add only when inside the aura (dist <= range). Paired with the remove
                    // threshold (range + HYST_FT) this leaves a stable band at the edge.
                    if (pairDistance(snap, host.token.id, target.id) > (b.range + EPS)) continue;
                }
                // "Already has a buff of this name" — checked against what will actually remain
                // after the deletes above, plus anything already planned for this token.
                if (survivingNames.has(b.name)) continue;
                // Debounce the apply flip — LAST gate, only when we're actually about to add.
                if (!canFlip(`apply:${host.actor.id}:${b.name}:${actor.id}`)) continue;

                adConsole(`ADDING: ${b.name} to ${actor.name}`);
                bucket(creates, target, { items: [] }).items.push(grantDataFor(snap, host, b));
                survivingNames.add(b.name);
            }
        }
    }

    return { creates, deletes };
}

// ---------- 3. applyPlan — the ONLY code here that writes ----------
async function applyPlan(plan) {
    const touched = new Set();
    try {
        // Deletes first, so a name freed this pass can be re-granted in the same pass.
        for (const e of plan.deletes.values()) {
            if (!e.ids.length) continue;
            touched.add(e.tokenId);
            await request("deleteItems",
                { tokenId: e.tokenId, actorId: e.actorId, ids: e.ids, render: false });
        }
        for (const e of plan.creates.values()) {
            if (!e.items.length) continue;
            touched.add(e.tokenId);
            await request("createItems",
                { tokenId: e.tokenId, actorId: e.actorId, items: e.items, render: false });
        }
    } finally {
        // Suppressing per-write renders means WE own the refresh — an actor that gets both a
        // delete and a create would otherwise render twice, and an open sheet must never be
        // left stale. In a finally so a failed write still leaves the UI truthful.
        for (const tokenId of touched) {
            const sheet = canvas.tokens.get(tokenId)?.actor?.sheet;
            if (sheet?.rendered) {
                try { sheet.render(false); } catch (e) { adError("sheet re-render failed", e); }
            }
        }
    }
}

// ---------- Infrastructure & GM Execution ----------
// Step 5 replaces this with a real request/response broker in gm-broker.js. Until then it keeps
// the original fire-and-forget semantics verbatim, so nothing about the split changes behaviour.
export async function request(action, data) {
    const payload = data || {};
    const gmOnline = game.users.some(u => u.isGM && u.active);

    // For most actions, we:
    // 1) Try locally (within this user's permissions)
    // 2) If a GM is online and we're not GM, ALSO ping the GM
    try {
        await handleGmAuraAction(action, payload);
    } catch (e) {
        adError("Local gmExec action failed (likely permission issue):", e);
    }

    if (!game.user.isGM && gmOnline) {
        game.socket.emit(SOCKET_CHANNEL, { action, data: payload, fromUserId: game.user.id });
    }
    return { ok: true };
}

// The GM-side receiver: when a player emits, a GM client actually performs the work. Registered
// and torn down by activate()/deactivate() rather than at load, so there is nothing left for the
// old "off before on" dance to clean up.
let _socketHandler = null;
function startSocketListener() {
    if (!game.user.isGM || _socketHandler) return;
    adConsole("Registering GM socket handler on", SOCKET_CHANNEL);
    _socketHandler = async (msg) => {
        if (!msg?.action) return;
        const { action, data, fromUserId } = msg;
        const fromName = game.users.get(fromUserId)?.name ?? fromUserId ?? "unknown";
        adConsole("GM socket received action:", action, "from", fromName, data);
        await handleGmAuraAction(action, data || {});
    };
    game.socket.on(SOCKET_CHANNEL, _socketHandler);
}
function stopSocketListener() {
    if (!_socketHandler) return;
    try { game.socket.off(SOCKET_CHANNEL, _socketHandler); } catch (e) { /* never registered */ }
    _socketHandler = null;
}

// Reconcile every token on the scene. Shared by the scheduleChanged action and the audit loop.
// The plan is empty for a settled scene, so applyPlan performs zero document writes.
//
// There is deliberately no per-token variant any more. A whole-scene pass is now cheap enough
// that reconciling one token is not worth a separate code path — and the old per-token version
// re-scanned every source actor for every target anyway, so "reconcile just this token" was
// never actually cheaper than reconciling all of them.
async function reconcileAll() {
    const snap = snapshotScene();
    // Recorded against the generation it was observed at, so the audit can skip scenes that
    // have no aura hosts until something actually changes. Captured BEFORE applyPlan, since our
    // own writes bump the generation and would otherwise invalidate it immediately.
    __lastHostCount = snap.hosts.length;
    __lastHostCountGen = __itemGeneration;
    const plan = computePlan(snap);
    await applyPlan(plan);
}

// ---------- Orphan cleanup (the accumulation a server restart does NOT fix) ----------
// reconcileAll only ever visits tokens on the CURRENT canvas, so an actor whose token leaves the
// scene keeps its granted copies indefinitely. Those persist in the world database across
// sessions, and since PF1 re-applies every change on the actor in O(n^2), they make that actor
// permanently slower to prepare. GM-invoked, batched one delete per actor.
//
// game.actors is a Collection in Foundry but a plain Map in the test harness — read both.
function allActors() {
    const c = game.actors;
    if (!c) return [];
    return c.contents ?? (typeof c.values === "function" ? [...c.values()] : []);
}

async function cleanupOrphans({ dryRun = false } = {}) {
    if (!game.user.isGM) {
        ui.notifications?.warn("Aura orphan cleanup must be run by a GM.");
        return { actors: 0, items: 0, dryRun };
    }

    // Index every buff that could legitimately be granting copies, by source actor + name —
    // the same identity pruning uses (link.sourceActorId + item name).
    const hostBuffByKey = new Map();
    for (const actor of allActors()) {
        for (const i of actor.items) {
            if (i.type !== "buff") continue;
            if (i.getFlag(TA_SCOPE, "counterOf")) continue;
            const key = `${actor.id}|${i.name}`;
            if (!hostBuffByKey.has(key)) hostBuffByKey.set(key, i);
        }
    }

    // Every actor that might hold granted copies: sidebar actors, plus the synthetic actors of
    // unlinked tokens on every scene (those live in scene data, not in game.actors).
    const targets = new Map();
    for (const a of allActors()) targets.set(`actor:${a.id}`, a);
    for (const scene of (game.scenes ?? [])) {
        for (const td of (scene.tokens ?? [])) {
            if (td.actor) targets.set(`token:${scene.id}:${td.id}`, td.actor);
        }
    }

    let actorsTouched = 0, itemsRemoved = 0;
    for (const actor of targets.values()) {
        const ids = [];
        for (const item of actor.items) {
            const link = item.getFlag(TA_SCOPE, "link");
            if (!link) continue;
            const host = hostBuffByKey.get(`${link.sourceActorId}|${item.name}`);
            // Deliberately NOT a range check: an off-scene recipient has no measurable distance
            // to its host, so only authoritative state removes a copy here. Range is still the
            // reconciler's job for tokens actually on the canvas.
            let orphaned = false;
            if (!host || !isHostActive(host)) orphaned = true;
            else {
                const eligible = host.getFlag(TA_SCOPE, "eligibleActors") || [];
                if (!eligible.includes(actor.id)) orphaned = true;
            }
            if (orphaned) ids.push(item.id);
        }
        if (!ids.length) continue;
        actorsTouched++;
        itemsRemoved += ids.length;
        if (!dryRun) await actor.deleteEmbeddedDocuments("Item", ids);
    }

    const msg = `${dryRun ? "Would remove" : "Removed"} ${itemsRemoved} orphaned granted buff(s) across ${actorsTouched} actor(s).`;
    console.log("AURA DISTRIBUTOR |", msg);
    ui.notifications?.info(msg);
    return { actors: actorsTouched, items: itemsRemoved, dryRun };
}

// ---------- Rebuild granted copies ----------
// The description is baked into a copy at grant time, so flipping the lean setting only affects
// FUTURE grants — and a settled scene never re-grants anything, so without this the setting
// would appear to do nothing, possibly for the rest of the session. Drop every granted copy and
// let one reconcile pass put them back in the new format.
async function rebuildGrantedCopies() {
    if (!game.user.isGM) return { items: 0 };
    return runExclusive(async () => {
        // The apply-debounce would otherwise suppress the immediate re-add of everything we
        // just deleted (same key, well inside FLAP_DEBOUNCE_MS).
        __flipLock.clear();

        let removed = 0;
        for (const token of canvas.tokens.placeables) {
            const actor = token.actor;
            if (!actor) continue;
            const ids = [];
            for (const item of actor.items) if (item.getFlag(TA_SCOPE, "link")) ids.push(item.id);
            if (!ids.length) continue;
            removed += ids.length;
            await request("deleteItems",
                { tokenId: token.id, actorId: actor.id, ids, render: false });
        }

        __lastFingerprint = "";   // force the next audit tick to plan rather than early-return

        // Deliberately NOT requestReconcile(): we are already inside runExclusive, and
        // requestReconcile queues onto the same _reconcileChain — awaiting it from in here
        // would wait on a task that cannot start until this one finishes. reconcileAll is the
        // raw pass; the surrounding runExclusive already provides the serialisation.
        await reconcileAll();

        adConsole(`rebuildGrantedCopies: replaced ${removed} granted copies (lean=${leanCopies()})`);
        return { items: removed };
    });
}

// ---------- Movement ----------
// posKey uses the SETTLED document coords; moveToken fires once per finished move.
let __lastPos = new Map();
function posKey(token) {
    let d = token.document ?? token;
    return `${d.x},${d.y},${d.elevation ?? 0}`;
}

// Reconcile a moved token (and, if it's a host, everyone else relative to it).
// GM-only and idempotence-guarded so rapid retriggers for the same settled position
// collapse to a single reconcile, funneled through the shared lock.
function onTokenMoved(token) {
    if (!game.user.isGM) return;
    if (!token?.actor) return;
    let key = posKey(token);
    if (__lastPos.get(token.id) === key) return;
    __lastPos.set(token.id, key);
    // One whole-scene pass regardless of whether the mover is a host. This replaces the old
    // "reconcile the mover, and if it's a host reconcile everyone else too" branch, which cost
    // a full scan per token (O(tokens^2)) whenever a host moved. Several tokens moving in the
    // same tick (a group drag) merge into a single pass.
    requestReconcile();
}

// PRIMARY: v13 moveToken fires after the move workflow concludes (settled coords).
let moveTokenHandler = (doc) => onTokenMoved(doc.object ?? canvas.tokens.get(doc.id));
// FALLBACK: updateToken — during animated moves doc.object coords may still be stale,
// so the posKey guard no-ops; it still catches instant/programmatic position changes.
let updateTokenHandler = (doc, change) => {
    if (!change || (!change.hasOwnProperty("x") && !change.hasOwnProperty("y"))) return;
    onTokenMoved(doc.object ?? canvas.tokens.get(doc.id));
};

// ---------- Hooks (idempotent re-registration) ----------
// The 700ms poll used to be the only thing catching tokens appearing/leaving, scene changes and
// items being created or deleted, because none of those were subscribed to. Bumping the item
// generation from each of them lets the cheap fingerprint tick notice within one interval, and
// leaves the unconditional 30s sweep as genuine paranoia rather than the primary mechanism.
const itemGenerationHandler = () => bumpItemGeneration();
const canvasReadyHandler = () => {
    // New scene: every cached position and the fingerprint refer to the old canvas.
    __lastPos.clear();
    __lastFingerprint = "";
    for (const t of canvas.tokens.placeables) __lastPos.set(t.id, posKey(t));
    bumpItemGeneration();
};

// The single source of truth for what this engine subscribes to. It used to be a hand-kept pair
// of lists — an "off everything stashed on game.pf1LinkedBuffs._*Handler" loop followed by the
// matching Hooks.on calls — because a re-run macro double-registered. A module's esmodule is
// imported once, and activate() is idempotent, so the whole stash-and-unhook mechanism is gone
// and one table now drives both directions.
const HOOKS = [
    ["updateToken", updateTokenHandler],
    ["moveToken", moveTokenHandler],
    ["updateItem", trackHostBuffs],
    // trackHostBuffs ignores updates made by other users; the fingerprint must not, so bump
    // separately for every item update regardless of who made it.
    ["updateItem", itemGenerationHandler],
    ["createItem", itemGenerationHandler],
    ["deleteItem", itemGenerationHandler],
    ["createToken", itemGenerationHandler],
    ["deleteToken", itemGenerationHandler],
    ["canvasReady", canvasReadyHandler],
];

// ---------- Lifecycle ----------
let _active = false;

// Called from main.js on `ready`. Everything here needs a live world: `game.user` decides
// whether the audit runs at all, and the position seed reads a canvas that has been drawn.
export function activate() {
    if (_active) return;
    _active = true;
    for (const [hook, fn] of HOOKS) Hooks.on(hook, fn);
    startSocketListener();
    // Seed last-known positions so the first moveToken after load reflects a real move.
    // canvasReady has usually already fired by the time `ready` runs, so the handler above
    // cannot be relied on for the FIRST scene — only for every scene change after it.
    seedPositions();
    startAudit();
}

export function deactivate() {
    if (!_active) return;
    _active = false;
    for (const [hook, fn] of HOOKS) Hooks.off(hook, fn);
    stopSocketListener();
    stopAudit();
}

function seedPositions() {
    __lastPos.clear();
    for (const t of (canvas?.tokens?.placeables ?? [])) __lastPos.set(t.id, posKey(t));
}

// ---------- Audit loop (GM-side reliability backstop) ----------
// Three tiers, because the old loop ran a FULL scene sweep every 700ms whether or not anything
// had changed — and that sweep got more expensive with every buff handed out, which is what
// made the client degrade over a session:
//
//   1. every AUDIT_INTERVAL_MS  — compare a cheap fingerprint; return if nothing moved/changed
//   2. fingerprint differs      — one coalesced reconcile pass
//   3. every FULL_SWEEP_MS      — one unconditional pass, ignoring the fingerprint
//
// Tier 3 exists because the fingerprint's item half is driven by hooks, so it cannot by itself
// detect a desync caused by a *missed* hook. It is the honest backstop; tiers 1-2 are the fast
// path. The tier-1 tick reads only token coordinates — its cost is flat in buff count.
const FULL_SWEEP_MS = 30000;

// Bumped by the item/token hooks. Any change to any item anywhere invalidates the fingerprint;
// we deliberately do not try to be clever about which item, since the counter must be cheap.
let __itemGeneration = 0;
function bumpItemGeneration() { __itemGeneration++; }

let __lastFingerprint = "";
function sceneFingerprint() {
    let fp = __itemGeneration + "|";
    for (const t of canvas.tokens.placeables) {
        const d = t.document ?? t;
        fp += `${t.id}:${d.x},${d.y},${d.elevation ?? 0};`;
    }
    return fp;
}

// Both of these Maps used to grow for the whole session and were only ever cleared by a client
// reload — measured at 17,400 entries and still climbing after five scene changes.
function evictStaleSessionState() {
    const now = Date.now();
    // Flip-debounce entries are only meaningful for FLAP_DEBOUNCE_MS; older ones are dead weight.
    for (const [k, t] of __flipLock) if (now - t >= FLAP_DEBOUNCE_MS) __flipLock.delete(k);
    // Position memory for tokens that have left the canvas.
    if (__lastPos.size) {
        const live = new Set(canvas.tokens.placeables.map(t => t.id));
        for (const id of [...__lastPos.keys()]) if (!live.has(id)) __lastPos.delete(id);
    }
}

let __auditBusy = false;
let __lastFullSweep = Date.now();
// Host count from the most recent full pass, plus the generation it was observed at. A scene
// with no aura hosts cannot need reconciling until some item somewhere changes, so we can skip
// even building the fingerprint string.
let __lastHostCount = -1;
let __lastHostCountGen = -1;
async function auditTick() {
    if (__auditBusy) return;
    __auditBusy = true;
    try {
        evictStaleSessionState();

        const now = Date.now();
        const forceFull = (now - __lastFullSweep) >= FULL_SWEEP_MS;
        if (!forceFull && __lastHostCount === 0 && __lastHostCountGen === __itemGeneration) return;

        const fp = sceneFingerprint();
        if (!forceFull && fp === __lastFingerprint) return;   // tier 1: nothing changed

        __lastFingerprint = fp;
        if (forceFull) __lastFullSweep = now;
        await runExclusive(reconcileAll);                     // tiers 2 and 3
    } finally { __auditBusy = false; }
}
let _auditTimer = null;
function stopAudit() {
    if (_auditTimer) { clearInterval(_auditTimer); _auditTimer = null; }
}
function startAudit() {
    stopAudit();
    if (!AUDIT_ENABLED || !game.user.isGM) return;
    _auditTimer = setInterval(() => {
        auditTick().catch(e => adError("audit tick error", e));
    }, AUDIT_INTERVAL_MS);
}

// ---------- Public surface ----------
// main.js hangs these on the module API. Everything below is a thin named wrapper around the
// internals above; there is no logic here.

export { getAuraRange, isHostActive, cleanupOrphans, rebuildGrantedCopies };

/** Resolves when all currently-queued reconciliation work has drained (test hook). */
export const idle = () => reconcileIdle();

/**
 * Exactly what the interval timer runs — fingerprint-gated, so measuring this measures the real
 * steady-state cost rather than an unconditional sweep the engine no longer performs.
 */
export async function tick() { await auditTick(); }

/** Unconditional full pass, ignoring the fingerprint. For manual "fix it now" use. */
export async function force() { await runExclusive(reconcileAll); }

/**
 * Sweep granted copies left on actors that are no longer on any scene the reconciler visits.
 * Pass { dryRun: true } to report without deleting.
 */
export const sweepOrphans = (opts) => runExclusive(() => cleanupOrphans(opts));

/** Create or remove the host's negating counter for an `onlyothers` buff. */
export const ensureCounter = (hostBuff) => ensureHostCounterForOnlyOthers(hostBuff);

/** Flip the lean-copies world setting. The setting's onChange triggers the rebuild. */
export async function setLeanCopies(value) {
    if (!game.user.isGM) { ui.notifications?.warn("Only a GM can change this setting."); return false; }
    await game.settings.set(MODULE_ID, SETTING_KEY, !!value);
    return !!value;
}
export const getLeanCopies = () => leanCopies();

export async function scheduleChanged(data = {}) {
    // Always route scheduleChanged through a GM when possible so that
    // add/remove buff reconciliation runs with full permissions.
    if (game.user.isGM) {
        adConsole("scheduleChanged invoked on GM client.", data);
        await handleGmAuraAction("scheduleChanged", data);
        return { ok: true };
    } else {
        adConsole("scheduleChanged invoked on non-GM; emitting to GM via socket.", data);
        game.socket.emit(SOCKET_CHANNEL, { action: "scheduleChanged", data, fromUserId: game.user.id });
        return { ok: true };
    }
}

/**
 * Live counters for the engine's session state. This exists because the perf harness used to
 * read `__flipLock.size` out of a vm context, which real ESM has no equivalent for — and because
 * it is exactly what you want in the console when a live world starts to feel slow.
 */
export function stats() {
    return {
        active: _active,
        flipLock: __flipLock.size,
        lastPos: __lastPos.size,
        hostCount: __lastHostCount,
        pendingReconcile: !!_pendingReconcile,
        auditRunning: !!_auditTimer,
    };
}

/** The load banner's text. main.js logs it once the engine is actually active. */
export function tuningSummary() {
    return `hysteresis ${HYST_FT}ft, debounce ${FLAP_DEBOUNCE_MS}ms, `
        + `audit ${AUDIT_ENABLED ? AUDIT_INTERVAL_MS + "ms" : "off"}, debug ${DEBUG ? "ON" : "off"}`;
}
