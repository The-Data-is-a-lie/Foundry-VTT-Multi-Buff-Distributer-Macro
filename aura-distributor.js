// =====================================================
// AURA DISTRIBUTOR v18 — TRUE AURA ENGINE (FIXED FLAGS)
// - Schedules are stored on host buffs using setFlag/getFlag:
//     scope: "true-aura-engine"
//     key:   "eligibleActors"  => Array<string actorId>
// - Recipient buff linkage stored in:
//     flags["true-aura-engine"].link = { sourceTokenId, sourceActorId, range }
// - GM socket exec hardened, logging preserved
// =====================================================

let TA_SCOPE = "world";  // Use "world" scope to ensure compatibility with Foundry's flag system
let SOCKET = "module.true-aura-engine";

// ---------- LOGGING OPTIONS ----------
let AD_LOG = {
  ENABLED: true,
  TO_CHAT: true,
  TO_CONSOLE: true,
  DEDUPE_MS: 1200,
  PLAYERS_SEE: true,
  LOG_AURA_GRANTED: true
};

function adConsole(...args) { if (AD_LOG.ENABLED && AD_LOG.TO_CONSOLE) console.log("AURA DISTRIBUTOR |", ...args); }

let __adRecent = new Map();
function adKeyedDedupe(key) {
  let now = Date.now();
  let last = __adRecent.get(key) ?? 0;
  if (now - last < AD_LOG.DEDUPE_MS) return false;
  __adRecent.set(key, now);
  return true;
}

async function adChatLog(htmlText, { whisperToGMOnly = false } = {}) {
  if (!AD_LOG.ENABLED || !AD_LOG.TO_CHAT) return;
  try {
    // let whisper = whisperToGMOnly ? ChatMessage.getWhisperRecipients("GM").map(u => u.id) : null;
    // await ChatMessage.create({ content: htmlText, whisper: whisperToGMOnly ? whisper : undefined });
  } catch (e) { adConsole("Chat log failed:", e); }
}

function fmtRange(rangeOrNull) {
  if (rangeOrNull === null) return "no range";
  if (rangeOrNull === 0) return "∞";
  return `${rangeOrNull} ft`;
}

// async function logBuffGranted({ sourceToken, targetActor, buffName, rangeOrNull, mode }) {
//   let key = `grant:${sourceToken?.id}:${targetActor?.id}:${buffName}:${mode}`;
//   if (!adKeyedDedupe(key)) return;
//   let whisperGMOnly = !AD_LOG.PLAYERS_SEE;
//   let src = sourceToken?.name ?? sourceToken?.actor?.name ?? "Host";
//   let tgt = targetActor?.name ?? "Target";
//   let label = mode === "refreshed" ? "REFRESHED" : "ADDED";
//   // await adChatLog(
//   //   `<div><b>${label}</b> — <i>${buffName}</i><br/>${src} → ${tgt} <span style="opacity:.75;">(${fmtRange(rangeOrNull)})</span></div>`,
//   //   { whisperToGMOnly }
//   // );
// }

// async function logBuffRemoved({ sourceActorId, targetActor, buffName, reason }) {
//   let key = `revoke:${sourceActorId}:${targetActor?.id}:${buffName}:${reason}`;
//   if (!adKeyedDedupe(key)) return;
//   let whisperGMOnly = !AD_LOG.PLAYERS_SEE;
//   let tgt = targetActor?.name ?? "Target";
//   // await adChatLog(
//   //   `<div><b>REMOVED</b> — <i>${buffName}</i><br/>from ${tgt} <span style="opacity:.75;">(${reason})</span></div>`,
//   //   { whisperToGMOnly }
//   // );
// }

// async function logAuraGranted({ sourceToken, targetActor, buffName, rangeOrNull }) {
//   if (!AD_LOG.LOG_AURA_GRANTED) return;
//   let key = `aura:${sourceToken?.id}:${targetActor?.id}:${buffName}`;
//   if (!adKeyedDedupe(key)) return;
//   let whisperGMOnly = !AD_LOG.PLAYERS_SEE;
//   let src = sourceToken?.name ?? sourceToken?.actor?.name ?? "Host";
//   let tgt = targetActor?.name ?? "Target";
//   // await adChatLog(
//   //   `<div><b>AURA GRANTED</b> — <i>${buffName}</i><br/>${src} → ${tgt} <span style="opacity:.75;">(${fmtRange(rangeOrNull)})</span></div>`,
//   //   { whisperToGMOnly }
//   // );
// }

// ---------- Description / parsing ----------
function getDescRaw(itemOrDoc) {
  let s = itemOrDoc?.system ?? {};
  let d = s.description;
  if (d && typeof d === "object") {
    if (typeof d.value === "string") return d.value;
    if (typeof d.content === "string") return d.content;
    if (typeof d.text === "string") return d.text;
  }
  if (typeof d === "string") return d;
  if (typeof s.details?.description === "string") return s.details.description;
  if (typeof s.summary === "string") return s.summary;
  return "";
}
function stripHtmlToText(html) {
  let div = document.createElement("div");
  div.innerHTML = (html ?? "").toString();
  return (div.textContent || div.innerText || "").replace(/\r/g, "");
}
function getDescText(itemOrDoc) { return stripHtmlToText(getDescRaw(itemOrDoc)); }

function getAuraRange(itemOrDoc) {
  let text = getDescText(itemOrDoc);
  let m = text.match(/Aura\s*Range\s*:\s*(\d+)/i) || text.match(/AuraRange\s*:\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}

// ---------- Distance ----------
// Per-move distance cache to avoid repeated expensive measurements
let __distanceCache = null;
const DIST_EPS = 0.001;
function rulerDistance(sourceToken, targetToken) {
  if (!sourceToken || !targetToken) return 0;
  const key = `${sourceToken.id}:${targetToken.id}`;
  if (__distanceCache && __distanceCache.has(key)) return __distanceCache.get(key);
  // Use measureDistance which returns a consistent distance in scene units (e.g., feet)
  const d = canvas.grid.measureDistance(sourceToken.center, targetToken.center);
  if (__distanceCache) __distanceCache.set(key, d);
  return d;
}

// ---------- Scheduling flags ----------
async function getEligibleActorIds(hostBuff) {
  let ids = await hostBuff.getFlag(TA_SCOPE, "eligibleActors");
  return Array.isArray(ids) ? ids : [];
}
async function setEligibleActorIds(hostBuff, ids) {
  await hostBuff.setFlag(TA_SCOPE, "eligibleActors", Array.isArray(ids) ? ids : []);
}

function tokensForActorId(actorId) {
  if (!actorId) return [];
  return canvas.tokens.placeables.filter(t => t?.actor?.id === actorId);
}

// ---------- PF1 active detection ----------
function isItemActivePF1(itemOrDoc) {
  let s = itemOrDoc?.system ?? {};
  if (typeof s.active === "boolean") return s.active;
  if (typeof s.active?.value === "boolean") return s.active.value;
  if (typeof s.disabled === "boolean") return s.disabled === false;
  if (typeof s.disabled?.value === "boolean") return s.disabled.value === false;
  if (typeof s.inactive === "boolean") return s.inactive === false;
  return false;
}

// ---------- Formula baking ----------
async function bakeBuffFormulas(buffData, sourceActor) {
  for (let change of buffData.system?.changes ?? []) {
    if (!change.formula) continue;
    try {
      let roll = Roll.create(change.formula, sourceActor.getRollData());
      await roll.evaluate({ async: true });
      change.formula = String(roll.total);
    } catch (e) { adConsole("formula eval failed", buffData.name, change.formula, e); }
  }
}

async function deleteEmbeddedByIds(actor, ids) {
  if (!ids?.length) return;
  try { await actor.deleteEmbeddedDocuments("Item", ids); }
  catch (e) { adConsole("delete failed", actor?.name, e); }
}

// Revoke a buff from an actor. If not GM, request the GM to perform the deletion.
async function revokeBuffFromActor(hostActorId, targetActor, ids, buffName, reason = "revoked") {
  console.log("hostActor Name", hostActorId.name, "targetActor", targetActor, "ids", ids, "buffName", buffName, "reason", reason);
  if (!targetActor) return;
  // If we're the GM, perform deletion locally and log
  if (game.user.isGM) {
    await deleteEmbeddedByIds(targetActor, ids);
    // await logBuffRemoved({ sourceActorId: hostActorId, targetActor, buffName, reason });
    return;
  }
  // Otherwise request the GM to remove the granted copy for this actor
  try {
    const gmReq = game.pf1LinkedBuffs?.gmExec?.request;
    if (typeof gmReq === "function") {
      const res = await gmReq("deleteGrantedCopyForActor", { hostActorId, buffName, actorId: targetActor.id, reason });
      if (!res?.ok) adConsole("revocation request failed", res?.error ?? "no GM");
    } else {
      adConsole("no gmExec available to request deletion");
    }
  } catch (e) { adConsole("revocation request exception", e); }
}

// ---------- Recipient link flag ----------
function getLinkFlag(item) {
  return item?.flags?.[TA_SCOPE]?.link ?? null;
}

// ---------- Upsert/delete recipient buff ----------
async function upsertRecipientBuffFromHost(sourceToken, targetActor, hostBuff, rangeOrNull) {
  let sameName = targetActor.items.filter(i => i.type === "buff" && i.name === hostBuff.name);

  let linked = sameName.find(i => {
    let link = getLinkFlag(i);
    return link?.sourceActorId === sourceToken.actor.id || link?.sourceTokenId === sourceToken.id;
  });

  let data = duplicate(hostBuff.toObject());
  delete data._id;
  data.system.active = true;

  await bakeBuffFormulas(data, sourceToken.actor);

  data.flags = data.flags || {};
  data.flags[TA_SCOPE] = data.flags[TA_SCOPE] || {};
  data.flags[TA_SCOPE].link = {
    sourceTokenId: sourceToken.id,
    sourceActorId: sourceToken.actor.id,
    range: rangeOrNull
  };

  try {
    if (linked) {
      adConsole(`[upsert] Updating linked buff "${hostBuff.name}" on ${targetActor.name}`);
      await linked.update(data);
      // Explicitly set the link flag to ensure it persists through updates
      await linked.setFlag(TA_SCOPE, "link", {
        sourceTokenId: sourceToken.id,
        sourceActorId: sourceToken.actor.id,
        range: rangeOrNull
      });
      let freshLink = getLinkFlag(targetActor.items.get(linked.id));
      adConsole(`[upsert-linked] After update+setFlag, link=${JSON.stringify(freshLink)}`);
      return;
    }
    if (sameName.length) {
      adConsole(`[upsert] Updating same-named buff "${hostBuff.name}" on ${targetActor.name}`);
      await sameName[0].update(data);
      // Explicitly set the link flag to ensure it persists through updates
      await sameName[0].setFlag(TA_SCOPE, "link", {
        sourceTokenId: sourceToken.id,
        sourceActorId: sourceToken.actor.id,
        range: rangeOrNull
      });
      let freshLink = getLinkFlag(targetActor.items.get(sameName[0].id));
      adConsole(`[upsert-sameName] After update+setFlag, link=${JSON.stringify(freshLink)}`);
      return;
    }
    adConsole(`[upsert] Creating new buff "${hostBuff.name}" on ${targetActor.name}`);
    let created = await targetActor.createEmbeddedDocuments("Item", [data]);
    if (created?.length) {
      let freshLink = getLinkFlag(targetActor.items.get(created[0].id));
      adConsole(`[upsert] After create, link=${JSON.stringify(freshLink)}`);
    }
    // await logBuffGranted({ sourceToken, targetActor, buffName: hostBuff.name, rangeOrNull, mode: "added" });
    // await logAuraGranted({ sourceToken, targetActor, buffName: hostBuff.name, rangeOrNull });
  } catch (e) { adConsole("upsert failed", targetActor?.name, hostBuff?.name, e); }
}

async function deleteGrantedCopyForActor(hostActorId, buffName, actorId, reason = "revoked") {
  for (let tok of tokensForActorId(actorId)) {
    let a = tok.actor;
    if (!a) continue;

    let toDelete = a.items.filter(i => {
      if (i.type !== "buff") return false;
      if (i.name !== buffName) return false;
      let link = getLinkFlag(i);
      return link?.sourceActorId === hostActorId;
    });

    if (toDelete.length) {
      await deleteEmbeddedByIds(a, toDelete.map(i => i.id));
      // await logBuffRemoved({ sourceActorId: hostActorId, targetActor: a, buffName, reason });
    }
  }
}

// ---------- Core logic ----------
async function ensureScheduledOnToken(sourceToken, targetToken, hostBuff) {
  let targetActor = targetToken.actor;
  if (!targetActor) return;
  if (!isItemActivePF1(hostBuff)) return;

  let eligible = await getEligibleActorIds(hostBuff);
  if (!eligible.includes(targetActor.id)) return;

  let range = getAuraRange(hostBuff);
  if (range !== null && range !== 0) {
    // Apply only while strictly less than range; remove when distance >= range
    if (rulerDistance(sourceToken, targetToken) >= (range - DIST_EPS)) return;
  }

  await upsertRecipientBuffFromHost(sourceToken, targetActor, hostBuff, range);
}

async function pruneLinkedOnToken(targetToken) {
  let actor = targetToken.actor;
  if (!actor) return;

  let allBuffs = actor.items.filter(i => i.type === "buff");
  let linked = allBuffs.filter(i => getLinkFlag(i));
  adConsole(`[prune] ${actor.name}: ${linked.length} linked buffs out of ${allBuffs.length} total`);
  for (let b of allBuffs.filter(x => !getLinkFlag(x))) {
    adConsole(`  [unlinked] "${b.name}"`);
  }

  for (let item of linked) {
    let link = getLinkFlag(item);
    let sourceToken = canvas.tokens.get(link.sourceTokenId);

    if (!sourceToken?.actor) {
      console.log("revoking due to missing source token/actor", link);
      await revokeBuffFromActor(link?.sourceActorId, actor, [item.id], item.name, "source missing");
      continue;
    }

    let sourceActor = sourceToken.actor;
    let hostBuff = sourceActor.items.find(i => i.type === "buff" && i.name === item.name);

    if (!hostBuff || !isItemActivePF1(hostBuff)) {
      console.log("revoking due to inactive/missing host buff", link);
      await revokeBuffFromActor(sourceActor.id, actor, [item.id], item.name, "host off");
      continue;
    }

    let eligible = await getEligibleActorIds(hostBuff);
    if (!eligible.includes(actor.id)) {
      console.log("revoking due to no longer eligible", link);
      await revokeBuffFromActor(sourceActor.id, actor, [item.id], item.name, "unscheduled");
      continue;
    }

    let hostRange = getAuraRange(hostBuff);
    if (hostRange !== null && hostRange !== 0) {
      let dist = rulerDistance(sourceToken, targetToken);
      if (dist >= (hostRange - DIST_EPS)) {
        console.log("revoking due to out of range", link, dist, hostRange);
        adConsole(`[prune-remove] "${item.name}": dist=${dist.toFixed(1)} >= range=${hostRange}`);
        await revokeBuffFromActor(sourceActor.id, actor, [item.id], item.name, "out of range");
        continue;
      }
    }
  }
}

async function refreshFromSource(sourceToken) {
  let sourceActor = sourceToken.actor;
  if (!sourceActor) return;

  let buffs = sourceActor.items.filter(i => i.type === "buff" && isItemActivePF1(i));
  for (let hostBuff of buffs) {
    let eligible = await getEligibleActorIds(hostBuff);
    if (!eligible.length) continue;

    for (let actorId of eligible) {
      for (let t of tokensForActorId(actorId)) {
        await pruneLinkedOnToken(t);
        await ensureScheduledOnToken(sourceToken, t, hostBuff);
      }
    }
  }
}

async function reconcileTokenAgainstAllHosts(token) {
  if (!token?.actor) return;
  await pruneLinkedOnToken(token);

  let tokenActorId = token.actor.id;
  for (let sourceToken of canvas.tokens.placeables) {
    let sourceActor = sourceToken.actor;
    if (!sourceActor) continue;

    let buffs = sourceActor.items.filter(i => i.type === "buff" && isItemActivePF1(i));
    for (let hostBuff of buffs) {
      let eligible = await getEligibleActorIds(hostBuff);
      if (!eligible.includes(tokenActorId)) continue;
      await ensureScheduledOnToken(sourceToken, token, hostBuff);
    }
  }
}

// ---------- Hooks (safe re-run) ----------
game.pf1LinkedBuffs = game.pf1LinkedBuffs || {};
game.pf1LinkedBuffs._auraDistributor = game.pf1LinkedBuffs._auraDistributor || {};
let prev = game.pf1LinkedBuffs._auraDistributor;

if (prev.updateToken) Hooks.off("updateToken", prev.updateToken);
if (prev.createToken) Hooks.off("createToken", prev.createToken);

let updateTokenHandler = async (doc, change) => { let moved = Object.prototype.hasOwnProperty.call(change ?? {}, "x") || Object.prototype.hasOwnProperty.call(change ?? {}, "y"); if (!moved) return; let token = doc.object; if (!token) return; 
// Prepare a per-move cache for distance calculations; cleared after processing 
__distanceCache = new Map(); 
    try { 
      // 1. Prune buffs that are no longer valid for THIS token 
      await pruneLinkedOnToken(token); 
      // 2. Reconcile this token entering ranges (cold add only) 
      await reconcileTokenAgainstAllHosts(token); 
      // 3. If THIS token is a source, update its recipients 
      if (token.actor) { await refreshFromSource(token); } 
    } 
    finally { __distanceCache = null; } 
  };

let createTokenHandler = async (doc) => {
  let token = doc.object;
  if (!token) return;
  await reconcileTokenAgainstAllHosts(token);
};

Hooks.on("updateToken", updateTokenHandler);
Hooks.on("createToken", createTokenHandler);

game.pf1LinkedBuffs._auraDistributor.updateToken = updateTokenHandler;
game.pf1LinkedBuffs._auraDistributor.createToken = createTokenHandler;

// ---------- Public API ----------
game.pf1LinkedBuffs.aura = game.pf1LinkedBuffs.aura || {};
game.pf1LinkedBuffs.aura.getAuraRange = getAuraRange;
game.pf1LinkedBuffs.aura.isItemActive = isItemActivePF1;
game.pf1LinkedBuffs.aura.getEligibleActorIds = getEligibleActorIds;
game.pf1LinkedBuffs.aura.setEligibleActorIds = setEligibleActorIds;
game.pf1LinkedBuffs.aura.deleteGrantedCopyForActor = deleteGrantedCopyForActor;
game.pf1LinkedBuffs.aura.scheduleChanged = async (hostToken) => {
  if (!hostToken?.actor) return;
  await refreshFromSource(hostToken);
  for (let t of canvas.tokens.placeables) await reconcileTokenAgainstAllHosts(t);
};

// ---------- GM socket exec ----------
game.pf1LinkedBuffs.gmExec = game.pf1LinkedBuffs.gmExec || {};
let gmExec = game.pf1LinkedBuffs.gmExec;
gmExec._pending = gmExec._pending || new Map();

function hasActiveGM() { return game.users?.some(u => u.active && u.isGM) ?? false; }

async function handleGMRequest(payload) {
  let { action, data, requestId, userId } = payload ?? {};
  if (!action || !requestId) return;
  if (!game.user.isGM) return;

  try {
    if (action === "updateHostBuffEligible") {
      let { hostActorId, buffId, eligibleIds } = data ?? {};
      let a = game.actors.get(hostActorId);
      let buff = a?.items?.get(buffId);
      if (!buff) throw new Error("Host buff not found");
      await buff.setFlag(TA_SCOPE, "eligibleActors", Array.isArray(eligibleIds) ? eligibleIds : []);
    }

    if (action === "deleteGrantedCopyForActor") {
      let { hostActorId, buffName, actorId, reason } = data ?? {};
      await deleteGrantedCopyForActor(hostActorId, buffName, actorId, reason ?? "revoked");
    }

    if (action === "scheduleChanged") {
      let { hostTokenId } = data ?? {};
      let tok = canvas.tokens.get(hostTokenId);
      if (!tok) throw new Error("Host token not found on GM canvas");
      await game.pf1LinkedBuffs.aura.scheduleChanged(tok);
    }

    game.socket.emit(SOCKET, { action: "reply", requestId, ok: true, to: userId });
  } catch (e) {
    game.socket.emit(SOCKET, { action: "reply", requestId, ok: false, error: String(e), to: userId });
  }
}

function handleReply(payload) {
  if (payload?.action !== "reply") return;
  if (payload?.to !== game.user.id) return;
  let pending = gmExec._pending.get(payload.requestId);
  if (!pending) return;
  gmExec._pending.delete(payload.requestId);
  pending.resolve(payload);
}

if (!gmExec._socketReady) {
  game.socket.on(SOCKET, (payload) => {
    if (payload?.action === "reply") return handleReply(payload);
    return handleGMRequest(payload);
  });
  gmExec._socketReady = true; 
}

gmExec.request = async (action, data) => {
  if (game.user.isGM) {
    await handleGMRequest({ action, data, requestId: crypto.randomUUID(), userId: game.user.id });
    return { ok: true, local: true };
  }
  if (!hasActiveGM()) return { ok: false, error: "No active GM online to execute aura updates." };

  let requestId = crypto.randomUUID();
  let userId = game.user.id;

  let p = new Promise((resolve) => {
    gmExec._pending.set(requestId, { resolve });
    setTimeout(() => {
      if (!gmExec._pending.has(requestId)) return;
      gmExec._pending.delete(requestId);
      resolve({ ok: false, error: "GM exec timed out (no reply)." });
    }, 6000);
  });

  game.socket.emit(SOCKET, { action, data, requestId, userId });
  let reply = await p;
  return { ok: !!reply.ok, error: reply.error };
};

game.pf1AuraEngineActiveV18 = true;
ui.notifications.info("AURA DISTRIBUTOR v18 running (namespaced flags fixed).");
