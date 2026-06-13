// =====================================================
// AURA DISTRIBUTOR v18.5 — ADD/SUBTRACT ENGINE
// =====================================================
let pingDelay = 2000; // ms delay for pinging clients to update after a change

let TA_SCOPE = "world"; // Matches your Picker script
// IMPORTANT:
// Socket messages are only relayed by Foundry on active system/module channels.
// Using a non-existent module channel will emit locally but not reach other clients.
// Route through the active system channel and namespace our payload.
let SOCKET = `system.${game.system.id}`;
let SOCKET_NS = "pf1LinkedBuffsAura";

function adConsole(...args) { console.log("AURA DISTRIBUTOR |", ...args); }

// Serialize all reconciliation / counter mutation so overlapping passes can't
// both pass the `alreadyHas` / `existing` guard and then each create a duplicate.
let _reconcileChain = Promise.resolve();
function runExclusive(fn) {
    _reconcileChain = _reconcileChain.then(fn, fn);
    return _reconcileChain;
}

// Centralized GM-side action handler so both local-GM calls and socket messages reuse the same logic
async function handleGmAuraAction(action, data) {
    // NEW ACTION: NOTIFY GM
    if (action === "notifyGM") {
        ui.notifications.info(data.message);

        await ChatMessage.create({
            content: data.message,
            whisper: ChatMessage.getWhisperRecipients("GM"),
            speaker: { alias: "Aura Engine" }
        });
        return;
    }

    const a = game.actors.get(data.actorId || data.hostActorId);
    if (!a && action !== "scheduleChanged") return;

    if (action === "deleteItems" && a) {
        await a.deleteEmbeddedDocuments("Item", data.ids);
    }

    if (action === "createItems" && a) {
        await a.createEmbeddedDocuments("Item", data.items);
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
        await runExclusive(async () => {
            for (let t of canvas.tokens.placeables) {
                await reconcileToken(t);
            }
        });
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

function rulerDistance(t1, t2) {
    let p1 = getTrueCenter(t1);
    let p2 = getTrueCenter(t2);
    return canvas.grid.measureDistance(p1, p2);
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

        let counterData = duplicate(resolved);
        delete counterData._id;
        counterData.name = counterName;
        counterData.system = counterData.system || {};
        counterData.system.active = true;
        // Replace (do NOT merge) our namespace: the resolved data was cloned from
        // the host buff and still carries its `eligibleActors` schedule. If we kept
        // it, reconcileToken would treat the counter as a host buff and distribute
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
    // Work on a duplicate of the item's data so we don't mutate the original
    let data = duplicate(item.toObject());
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
            console.warn("Failed to evaluate resolved formula:", expr, e);
        }
    }
    console.log("Converting stat buffs for", item.name, "with changes", changes);

    return data;
}


// ---------- Host Buff State Tracking ----------
async function trackHostBuffs(item, change, options, userId) {
    // When you turn on/off buffs on the character sheet
    
    // Ensure it only works for one player to avoid duplicate processing (since all clients see item updates)
    if (userId !== game.user.id) return;

    // 1. Only care if it's a buff and the 'active' state changed
    if (item.type !== "buff" || !hasProperty(change, "system.active")) return;

    // 2. Check if this item is actually a "Host Buff" (has our flags)
    const isHost = item.getFlag(TA_SCOPE, "eligibleActors");
    if (!isHost) return;

    const state = change.system.active ? "ACTIVATED" : "DEACTIVATED";
    adConsole(`Host Buff '${item.name}' ${state} on ${item.parent.name}. Reconciling scene...`);

    // Ensure host counter exists/removed on the GM. If we're not GM, ask GM to do it.
    try {
        if (game.user.isGM) await ensureHostCounterForOnlyOthers(item);
        else await game.pf1LinkedBuffs.gmExec.request("ensureHostCounter", { hostActorId: item.parent.id, buffId: item.id });
    } catch (e) {
        adConsole('Error ensuring host counter for onlyOthers:', e);
    }

    // 3. Trigger reconciliation for all tokens on the map
    // We use the GM execution request you already built to keep it synced
    await game.pf1LinkedBuffs.aura.scheduleChanged();
}


// ---------- SUBTRACT LOGIC (Pruning) ----------
async function pruneLinkedOnToken(targetToken) {
    let actor = targetToken.actor;
    if (!actor) return;

    // Only look at buffs that have our specific link flag
    let linkedBuffs = actor.items.filter(i => i.getFlag(TA_SCOPE, "link"));

    for (let item of linkedBuffs) {
        let link = item.getFlag(TA_SCOPE, "link");
        let sourceToken = canvas.tokens.get(link.sourceTokenId);
        let hostBuff = sourceToken?.actor?.items.find(i => i.name === item.name);

        let shouldRemove = false;
        let reason = "";

        if (!sourceToken || !hostBuff) {
            shouldRemove = true;
            reason = "source/host missing";
        } else if (!isHostActive(hostBuff)) {
            shouldRemove = true;
            reason = "host buff disabled";
        } else {
            let eligible = hostBuff.getFlag(TA_SCOPE, "eligibleActors") || [];
            if (!eligible.includes(actor.id)) {
                shouldRemove = true;
                reason = "unscheduled";
            } else {
                let range = getAuraRange(hostBuff);
                let dist = rulerDistance(sourceToken, targetToken);
                console.log("dist", dist);
                if (range !== null && range !== 0 && dist >= (range - 0.1)) {
                    shouldRemove = true;
                    reason = "out of range";
                }
            }
        }

        // Re-enabled: actually remove stale copies. (The GM notification was the
        // annoying part — only that was meant to be disabled, not the deletion.)
        if (shouldRemove) {
            adConsole(`SUBTRACTING: ${item.name} from ${actor.name} (${reason})`);
            await game.pf1LinkedBuffs.gmExec.request("deleteItems", { actorId: actor.id, ids: [item.id] });
        }
    }
}

// ---------- ADD LOGIC (Ensuring) ----------
async function ensureScheduledOnToken(sourceToken, targetToken, hostBuff) {
    let targetActor = targetToken.actor;
    if (!targetActor || !isHostActive(hostBuff)) return;

    // Never distribute counter buffs — they exist only to negate the host's own copy.
    if (hostBuff.getFlag(TA_SCOPE, "counterOf")) return;

    let eligible = hostBuff.getFlag(TA_SCOPE, "eligibleActors") || [];
    if (!eligible.includes(targetActor.id)) return;

    let range = getAuraRange(hostBuff);
    if (range !== null && range !== 0) {
        if (rulerDistance(sourceToken, targetToken) >= (range - 0.1)) return;
    }

    // Check if the target already has a buff with the same name.
    let alreadyHas = targetActor.items.some(i => i.name === hostBuff.name);
    if (alreadyHas) {
        adConsole(`Skipping add: ${hostBuff.name} already exists on ${targetActor.name}`);
        return;
    }

    adConsole(`ADDING: ${hostBuff.name} to ${targetActor.name}`);

    // // Don't use this notification method (it's annoying and appears in the top right log instead of chat)
    // // NOTIFY GM OF ADDITION
    // await game.pf1LinkedBuffs.gmExec.request("notifyGM", { 
    //     message: `🟢 <b>${hostBuff.name}</b> added to <b>${targetActor.name}</b>` 
    // });

    // Counters are handled when the host's buff toggles (in trackHostBuffs)

    let data = convertStatBuffsData(hostBuff, sourceToken.actor);
    console.log("data to copy zzzzzz", data);
    delete data._id;
    data.system.active = true;
    data.flags = { [TA_SCOPE]: { link: { sourceTokenId: sourceToken.id, sourceActorId: sourceToken.actor.id, range: range } } };
    await targetActor.createEmbeddedDocuments("Item", [data]);
}

// ---------- Infrastructure & GM Execution ----------
game.pf1LinkedBuffs = game.pf1LinkedBuffs || {};
game.pf1LinkedBuffs.gmExec = {
    request: async (action, data) => {
        const payload = data || {};
        const gmOnline = game.users.some(u => u.isGM && u.active);

        // For most actions, we:
        // 1) Try locally (within this user's permissions)
        // 2) If a GM is online and we're not GM, ALSO ping the GM
        try {
            await handleGmAuraAction(action, payload);
        } catch (e) {
            adConsole("Local gmExec action failed (likely permission issue):", e);
        }

        if (!game.user.isGM && gmOnline) {
            game.socket.emit(SOCKET, { [SOCKET_NS]: { action, data: payload, fromUserId: game.user.id } });
        }
        return { ok: true };
    }
};

// Ensure that when players emit socket messages, a GM client actually performs the GM-side work
if (game.user.isGM) {
    try {
        if (game.pf1LinkedBuffs._socketHandler) {
            game.socket.off(SOCKET, game.pf1LinkedBuffs._socketHandler);
        }
    } catch (e) {
        // ignore if not previously registered
    }

    adConsole("Registering GM socket handler on", SOCKET, "namespace", SOCKET_NS);

    game.pf1LinkedBuffs._socketHandler = async (payload) => {
        const msg = payload?.[SOCKET_NS];
        if (!msg?.action) return;
        const { action, data, fromUserId } = msg;
        const fromName = game.users.get(fromUserId)?.name ?? fromUserId ?? "unknown";
        adConsole("GM socket received action:", action, "from", fromName, data);
        await handleGmAuraAction(action, data || {});
    };

    game.socket.on(SOCKET, game.pf1LinkedBuffs._socketHandler);
}

async function reconcileToken(token) {
    if (!token.actor) return;
    
    // 1. SUBTRACT first
    await pruneLinkedOnToken(token);

    // 2. ADD second
    for (let source of canvas.tokens.placeables) {
        if (!source.actor) continue;
        let hostBuffs = source.actor.items.filter(i => i.type === "buff" && isHostActive(i) && !i.getFlag(TA_SCOPE, "counterOf"));
        for (let hb of hostBuffs) {
            await ensureScheduledOnToken(source, token, hb);
        }
    }
}

// ---------- Hooks ----------
let updateTokenHandler = async (doc, change, options, userId) => {
    // Only the GM should drive reconciliation on movement to avoid permission errors
    if (!game.user.isGM) return;

    // Only trigger if coordinates changed
    if (!change.hasOwnProperty("x") && !change.hasOwnProperty("y")) return;

    // Use a small delay (setTimeout) to ensure the spatial map has updated 
    // and animations have initialized or finished.
    setTimeout(() => {
        let movedToken = doc.object;
        if (!movedToken || !movedToken.actor) return;

        adConsole(`Processing movement for ${movedToken.name}...`);

        // Queue onto the shared lock so a movement reconcile can't interleave
        // with a scheduleChanged reconcile and produce duplicate copies.
        runExclusive(async () => {
            // 1. Check the token that moved
            await reconcileToken(movedToken);

            // 2. If a host moved, update everyone else relative to them
            let isHost = movedToken.actor.items.some(i => i.getFlag(TA_SCOPE, "eligibleActors"));
            if (isHost) {
                for (let t of canvas.tokens.placeables) {
                    if (t.id !== movedToken.id) {
                        await reconcileToken(t);
                    }
                }
            }
        });
    }, pingDelay);
};

Hooks.off("updateToken", game.pf1LinkedBuffs._handler);
Hooks.on("updateToken", updateTokenHandler);

Hooks.on("updateItem", trackHostBuffs);

game.pf1LinkedBuffs._handler = updateTokenHandler;

// API Registration
game.pf1LinkedBuffs.aura = {
    getAuraRange: getAuraRange,
    isItemActive: isHostActive,
    scheduleChanged: async (data = {}) => {
        // Always route scheduleChanged through a GM when possible so that
        // add/remove buff reconciliation runs with full permissions.
        if (game.user.isGM) {
            adConsole("scheduleChanged invoked on GM client.", data);
            await handleGmAuraAction("scheduleChanged", data);
            return { ok: true };
        } else {
            adConsole("scheduleChanged invoked on non-GM; emitting to GM via socket.", data);
            game.socket.emit(SOCKET, { [SOCKET_NS]: { action: "scheduleChanged", data, fromUserId: game.user.id } });
            return { ok: true };
        }
    }
};

game.pf1AuraEngineActiveV18 = true; 
adConsole("v18.5 Focus Engine Active.");