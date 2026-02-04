// =====================================================
// AURA DISTRIBUTOR v18.5 — ADD/SUBTRACT ENGINE
// =====================================================

let TA_SCOPE = "world"; // Matches your Picker script
let SOCKET = "module.true-aura-engine";

function adConsole(...args) { console.log("AURA DISTRIBUTOR |", ...args); }

// ---------- Parsing & Helpers ----------
function getAuraRange(item) {
    const text = (item.system?.description?.value || "").replace(/(<([^>]+)>)/gi, "");
    const m = text.match(/Aura\s*Range\s*:\s*(\d+)/i);
    return m ? Number(m[1]) : null;
}

function isHostActive(item) {
    return item.system?.active ?? false;
}

function getTrueCenter(token) {
    const doc = token.document ?? token;
    const gridSize = canvas.grid.size;
    return {
        x: doc.x + (doc.width * gridSize) / 2,
        y: doc.y + (doc.height * gridSize) / 2
    };
}

function rulerDistance(t1, t2) {
    const p1 = getTrueCenter(t1);
    const p2 = getTrueCenter(t2);
    return canvas.grid.measureDistance(p1, p2);
}

// ---------- SUBTRACT LOGIC (Pruning) ----------
async function pruneLinkedOnToken(targetToken) {
    const actor = targetToken.actor;
    if (!actor) return;

    // Only look at buffs that have our specific link flag
    const linkedBuffs = actor.items.filter(i => i.getFlag(TA_SCOPE, "link"));

    for (let item of linkedBuffs) {
        const link = item.getFlag(TA_SCOPE, "link");
        const sourceToken = canvas.tokens.get(link.sourceTokenId);
        const hostBuff = sourceToken?.actor?.items.find(i => i.name === item.name);

        let shouldRemove = false;
        let reason = "";

        if (!sourceToken || !hostBuff) {
            shouldRemove = true;
            reason = "source/host missing";
        } else if (!isHostActive(hostBuff)) {
            shouldRemove = true;
            reason = "host buff disabled";
        } else {
            const eligible = hostBuff.getFlag(TA_SCOPE, "eligibleActors") || [];
            if (!eligible.includes(actor.id)) {
                shouldRemove = true;
                reason = "unscheduled";
            } else {
                const range = getAuraRange(hostBuff);
                const dist = rulerDistance(sourceToken, targetToken);
                if (range !== null && range !== 0 && dist >= (range - 0.1)) {
                    shouldRemove = true;
                    reason = "out of range";
                }
            }
        }

        if (shouldRemove) {
            adConsole(`SUBTRACTING: ${item.name} from ${actor.name} (${reason})`);
            await game.pf1LinkedBuffs.gmExec.request("deleteItems", { actorId: actor.id, ids: [item.id] });
        }
    }
}

// ---------- ADD LOGIC (Ensuring) ----------
async function ensureScheduledOnToken(sourceToken, targetToken, hostBuff) {
    const targetActor = targetToken.actor;
    if (!targetActor || !isHostActive(hostBuff)) return;

    const eligible = hostBuff.getFlag(TA_SCOPE, "eligibleActors") || [];
    if (!eligible.includes(targetActor.id)) return;

    const range = getAuraRange(hostBuff);
    if (range !== null && range !== 0) {
        if (rulerDistance(sourceToken, targetToken) >= (range - 0.1)) return;
    }

    // Check if they already have a linked version of this specific buff from this specific host
    const alreadyHas = targetActor.items.some(i => 
        i.name === hostBuff.name && 
        i.getFlag(TA_SCOPE, "link")?.sourceActorId === sourceToken.actor.id
    );

    if (!alreadyHas) {
        adConsole(`ADDING: ${hostBuff.name} to ${targetActor.name}`);
        let data = hostBuff.toObject();
        delete data._id;
        data.system.active = true;
        data.flags = {
            [TA_SCOPE]: {
                link: {
                    sourceTokenId: sourceToken.id,
                    sourceActorId: sourceToken.actor.id,
                    range: range
                }
            }
        };
        await targetActor.createEmbeddedDocuments("Item", [data]);
    }
}

// ---------- Infrastructure & GM Execution ----------
game.pf1LinkedBuffs = game.pf1LinkedBuffs || {};
game.pf1LinkedBuffs.gmExec = {
    request: async (action, data) => {
        if (game.user.isGM) {
            const a = game.actors.get(data.actorId || data.hostActorId);
            if (action === "deleteItems" && a) await a.deleteEmbeddedDocuments("Item", data.ids);
            if (action === "updateHostBuffEligible") {
                const buff = a?.items.get(data.buffId);
                if (buff) await buff.setFlag(TA_SCOPE, "eligibleActors", data.eligibleIds);
            }
            if (action === "scheduleChanged") {
                for (let t of canvas.tokens.placeables) await reconcileToken(t);
            }
            return { ok: true };
        }
        game.socket.emit(SOCKET, { action, data });
        return { ok: true };
    }
};

async function reconcileToken(token) {
    if (!token.actor) return;
    
    // 1. SUBTRACT first
    await pruneLinkedOnToken(token);

    // 2. ADD second
    for (let source of canvas.tokens.placeables) {
        if (!source.actor) continue;
        const hostBuffs = source.actor.items.filter(i => i.type === "buff" && isHostActive(i));
        for (let hb of hostBuffs) {
            await ensureScheduledOnToken(source, token, hb);
        }
    }
}

// ---------- Hooks ----------
let updateTokenHandler = async (doc, change) => {
    if (!change.hasOwnProperty("x") && !change.hasOwnProperty("y")) return;
    const movedToken = doc.object;
    
    // Check the token that moved
    await reconcileToken(movedToken);

    // If a host moved, update everyone else
    const isHost = movedToken.actor?.items.some(i => i.getFlag(TA_SCOPE, "eligibleActors"));
    if (isHost) {
        for (let t of canvas.tokens.placeables) {
            if (t.id !== movedToken.id) await reconcileToken(t);
        }
    }
};

Hooks.off("updateToken", game.pf1LinkedBuffs._handler);
Hooks.on("updateToken", updateTokenHandler);
game.pf1LinkedBuffs._handler = updateTokenHandler;

// API Registration
game.pf1LinkedBuffs.aura = {
    getAuraRange: getAuraRange,
    isItemActive: isHostActive,
    scheduleChanged: async () => { await game.pf1LinkedBuffs.gmExec.request("scheduleChanged", {}); }
};

game.pf1AuraEngineActiveV18 = true; 
adConsole("v18.5 Focus Engine Active.");