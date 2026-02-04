// =====================================================
// AURA DISTRIBUTOR v29 — TRUE AURA ENGINE (PF1/FVTT13)
// Based on v27 (working), minimal changes to fix boundary flapping:
//  - Distance uses canvas.grid.measureDistances (5-10-5-10 diagonals)
//  - Hysteresis: apply when dist <= range, remove only when dist > range + HYST_FT
//  - Debounce apply/remove per (hostActorId, buffName, targetActorId)
//  - Keeps refreshToken movement watcher with position-change guard (low load)
//  - Keeps updateToken best-effort
//  - Keeps host-off fast-path removal (updateItem) + audit loop
// =====================================================

const TAE_SCOPE = "world";
const TAE_KEY_ELIGIBLE = "taeEligibleActors";
const TAE_KEY_LINK = "taeLink";
const SOCKET = "module.true-aura-engine";

const AUDIT = {
  ENABLED: true,
  INTERVAL_MS: 700,
  MAX_TOKENS_PER_TICK: 160,
  MAX_HOSTS_PER_TICK: 30
};

// PF1-friendly boundary stability
const HYST_FT = 5;              // remove only after you exceed range + 5 ft
const FLAP_DEBOUNCE_MS = 600;   // don't flip same pair faster than this

const EPS = 1e-6;

// ---------- LOGGING (added/removed only; deduped) ----------
const AD_LOG = {
  ENABLED: true,
  TO_CHAT: true,
  TO_CONSOLE: false,
  PLAYERS_SEE: true,
  DEDUPE_MS: 1200
};
function adConsole(...args) { if (AD_LOG.ENABLED && AD_LOG.TO_CONSOLE) console.log("AURA DISTRIBUTOR |", ...args); }

const __adRecent = new Map();
function adKeyedDedupe(key) {
  const now = Date.now();
  const last = __adRecent.get(key) ?? 0;
  if (now - last < AD_LOG.DEDUPE_MS) return false;
  __adRecent.set(key, now);
  return true;
}
async function adChatLog(htmlText, { whisperToGMOnly = false } = {}) {
  if (!AD_LOG.ENABLED || !AD_LOG.TO_CHAT) return;
  const whisper = whisperToGMOnly ? ChatMessage.getWhisperRecipients("GM").map(u => u.id) : null;
  await ChatMessage.create({ content: htmlText, whisper: whisperToGMOnly ? whisper : undefined });
}
function fmtRange(rangeOrNull) {
  if (rangeOrNull === null) return "no range";
  if (rangeOrNull === 0) return "∞";
  return `${rangeOrNull} ft`;
}
async function logAdded({ sourceToken, targetActor, buffName, rangeOrNull }) {
  const key = `added:${sourceToken?.id}:${targetActor?.id}:${buffName}`;
  if (!adKeyedDedupe(key)) return;
  const whisperGMOnly = !AD_LOG.PLAYERS_SEE;
  const src = sourceToken?.name ?? sourceToken?.actor?.name ?? "Host";
  const tgt = targetActor?.name ?? "Target";
  await adChatLog(
    `<div><b>ADDED</b> — <i>${buffName}</i><br/>${src} → ${tgt} <span style="opacity:.75;">(${fmtRange(rangeOrNull)})</span></div>`,
    { whisperToGMOnly: whisperGMOnly }
  );
}
async function logRemoved({ sourceActorId, targetActor, buffName, reason }) {
  const key = `removed:${sourceActorId}:${targetActor?.id}:${buffName}:${reason}`;
  if (!adKeyedDedupe(key)) return;
  const whisperGMOnly = !AD_LOG.PLAYERS_SEE;
  const tgt = targetActor?.name ?? "Target";
  await adChatLog(
    `<div><b>REMOVED</b> — <i>${buffName}</i><br/>from ${tgt} <span style="opacity:.75;">(${reason})</span></div>`,
    { whisperToGMOnly: whisperGMOnly }
  );
}

// ---------- Description parsing ----------
function getDescRaw(itemOrDoc) {
  const s = itemOrDoc?.system ?? {};
  const d = s.description;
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
  const div = document.createElement("div");
  div.innerHTML = (html ?? "").toString();
  return (div.textContent || div.innerText || "").replace(/\r/g, "");
}
function getDescText(itemOrDoc) { return stripHtmlToText(getDescRaw(itemOrDoc)); }
function getAuraRange(itemOrDoc) {
  const text = getDescText(itemOrDoc);
  const m = text.match(/Aura\s*Range\s*:\s*(\d+)/i) || text.match(/AuraRange\s*:\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}

// ---------- Distance (RESPECTS 5–10 diagonals) ----------
function distUnitsGridRule(tokenA, tokenB) {
  try {
    const ray = new Ray(tokenA.center, tokenB.center);
    const distances = canvas.grid.measureDistances([{ ray }], { gridSpaces: true });
    const d = distances?.[0];
    return Number.isFinite(d) ? d : null;
  } catch (e) {
    return null;
  }
}

// ---------- PF1 active detection ----------
function toBool(v) {
  if (v === true || v === false) return v;
  if (v === 1 || v === 0) return !!v;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true","yes","on","1"].includes(s)) return true;
    if (["false","no","off","0"].includes(s)) return false;
  }
  return undefined;
}
function isItemActivePF1(itemOrDoc) {
  const s = itemOrDoc?.system ?? {};
  let v;

  if (Object.prototype.hasOwnProperty.call(s, "active")) {
    if (typeof s.active === "object" && s.active && Object.prototype.hasOwnProperty.call(s.active, "value")) {
      v = toBool(s.active.value);
      if (v !== undefined) return v;
    } else {
      v = toBool(s.active);
      if (v !== undefined) return v;
    }
  }
  if (Object.prototype.hasOwnProperty.call(s, "inactive")) {
    v = toBool(s.inactive);
    if (v !== undefined) return !v;
  }
  if (Object.prototype.hasOwnProperty.call(s, "disabled")) {
    v = toBool(s.disabled);
    if (v !== undefined) return !v;
  }
  if (typeof s.disabled === "object" && s.disabled && Object.prototype.hasOwnProperty.call(s.disabled, "value")) {
    v = toBool(s.disabled.value);
    if (v !== undefined) return !v;
  }
  return false;
}

// ---------- Flags (getFlag only) ----------
async function getLink(item) {
  try { return await item.getFlag(TAE_SCOPE, TAE_KEY_LINK); } catch (e) { return null; }
}
async function getEligibleActorIds(hostBuff) {
  try {
    const ids = await hostBuff.getFlag(TAE_SCOPE, TAE_KEY_ELIGIBLE);
    return Array.isArray(ids) ? ids : [];
  } catch (e) { return []; }
}

// ---------- Formula baking (FVTT13 compat) ----------
function bakeBuffFormulasSync(buffData, sourceActor) {
  for (const change of buffData.system?.changes ?? []) {
    if (!change.formula) continue;
    try {
      const roll = Roll.create(change.formula, sourceActor.getRollData());
      roll.evaluateSync();
      change.formula = String(roll.total);
    } catch (e) {}
  }
}

// ---------- Debounce per pair ----------
const __flipLock = new Map();
function canFlip(key) {
  const now = Date.now();
  const last = __flipLock.get(key) ?? 0;
  if (now - last < FLAP_DEBOUNCE_MS) return false;
  __flipLock.set(key, now);
  return true;
}

// ---------- GM socket exec ----------
game.pf1LinkedBuffs = game.pf1LinkedBuffs || {};
game.pf1LinkedBuffs.gmExec = game.pf1LinkedBuffs.gmExec || {};
const gmExec = game.pf1LinkedBuffs.gmExec;
gmExec._pending = gmExec._pending || new Map();

function hasActiveGM() { return game.users?.some(u => u.active && u.isGM) ?? false; }
function tokensForActorId(actorId) {
  if (!actorId) return [];
  return canvas.tokens.placeables.filter(t => t?.actor?.id === actorId);
}

async function gmDeleteGrantedCopyForActor(hostActorId, buffName, actorId, reason) {
  for (const tok of tokensForActorId(actorId)) {
    const a = tok.actor;
    if (!a) continue;

    const candidates = a.items.filter(i => i.type === "buff" && i.name === buffName);
    const toDelete = [];
    for (const it of candidates) {
      const link = await getLink(it);
      if (link?.sourceActorId === hostActorId) toDelete.push(it.id);
    }

    if (toDelete.length) {
      await a.deleteEmbeddedDocuments("Item", toDelete);
      await logRemoved({ sourceActorId: hostActorId, targetActor: a, buffName, reason });
    }
  }
}

async function gmDeleteAllGrantedCopiesForHostBuff(hostActorId, buffName, reason) {
  for (const tok of canvas.tokens.placeables) {
    const a = tok.actor;
    if (!a) continue;

    const candidates = a.items.filter(i => i.type === "buff" && i.name === buffName);
    const toDelete = [];
    for (const it of candidates) {
      const link = await getLink(it);
      if (link?.sourceActorId === hostActorId) toDelete.push(it.id);
    }

    if (toDelete.length) {
      await a.deleteEmbeddedDocuments("Item", toDelete);
      await logRemoved({ sourceActorId: hostActorId, targetActor: a, buffName, reason });
    }
  }
}

async function handleGMRequest(payload) {
  const { action, data, requestId, userId } = payload ?? {};
  if (!action || !requestId) return;
  if (!game.user.isGM) return;

  try {
    if (action === "updateHostBuffEligible") {
      const { hostActorId, buffId, eligibleIds } = data ?? {};
      const a = game.actors.get(hostActorId);
      const buff = a?.items?.get(buffId);
      if (!buff) throw new Error("Host buff not found");
      await buff.setFlag(TAE_SCOPE, TAE_KEY_ELIGIBLE, Array.isArray(eligibleIds) ? eligibleIds : []);
    }

    if (action === "deleteGrantedCopyForActor") {
      const { hostActorId, buffName, actorId, reason } = data ?? {};
      await gmDeleteGrantedCopyForActor(hostActorId, buffName, actorId, reason ?? "revoked");
    }

    if (action === "deleteAllGrantedCopiesForHostBuff") {
      const { hostActorId, buffName, reason } = data ?? {};
      await gmDeleteAllGrantedCopiesForHostBuff(hostActorId, buffName, reason ?? "host off");
    }

    if (action === "scheduleChanged") {
      const { hostTokenId } = data ?? {};
      const tok = canvas.tokens.get(hostTokenId);
      if (!tok) throw new Error("Host token not found on canvas");
      await refreshFromSource(tok);
      await auditPruneAll(true);
      await applyToTokenFromAllHostsIfScheduled(tok); // if host is also a recipient
    }

    game.socket.emit(SOCKET, { action: "reply", requestId, ok: true, to: userId });
  } catch (e) {
    game.socket.emit(SOCKET, { action: "reply", requestId, ok: false, error: String(e), to: userId });
  }
}

function handleReply(payload) {
  if (payload?.action !== "reply") return;
  if (payload?.to !== game.user.id) return;
  const pending = gmExec._pending.get(payload.requestId);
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

  const requestId = crypto.randomUUID();
  const userId = game.user.id;

  const p = new Promise((resolve) => {
    gmExec._pending.set(requestId, { resolve });
    setTimeout(() => {
      if (!gmExec._pending.has(requestId)) return;
      gmExec._pending.delete(requestId);
      resolve({ ok: false, error: "GM exec timed out (no reply)." });
    }, 6000);
  });

  game.socket.emit(SOCKET, { action, data, requestId, userId });
  return await p;
};

// ---------- Apply (upsert) ----------
async function upsertRecipientBuffFromHost(sourceToken, targetActor, hostBuff, rangeOrNull) {
  const sameName = targetActor.items.filter(i => i.type === "buff" && i.name === hostBuff.name);

  let linked = null;
  for (const it of sameName) {
    const link = await getLink(it);
    if (link?.sourceActorId === sourceToken.actor.id || link?.sourceTokenId === sourceToken.id) { linked = it; break; }
  }

  const data = duplicate(hostBuff.toObject());
  delete data._id;
  data.system = data.system || {};
  data.system.active = true;

  bakeBuffFormulasSync(data, sourceToken.actor);

  data.flags = data.flags || {};
  data.flags[TAE_SCOPE] = data.flags[TAE_SCOPE] || {};
  data.flags[TAE_SCOPE][TAE_KEY_LINK] = {
    sourceTokenId: sourceToken.id,
    sourceActorId: sourceToken.actor.id,
    range: rangeOrNull
  };

  if (linked) { await linked.update(data); return; }
  if (sameName.length) { await sameName[0].update(data); return; }

  await targetActor.createEmbeddedDocuments("Item", [data]);
  await logAdded({ sourceToken, targetActor, buffName: hostBuff.name, rangeOrNull });
}

// ---------- Range logic with hysteresis ----------
function shouldApply(range, dist) {
  if (range === null) return false;
  if (range === 0) return true;
  return dist !== null && dist <= (range + EPS);
}
function shouldRemove(range, dist) {
  if (range === null) return false;
  if (range === 0) return false;
  // only remove after exceeding range + hysteresis buffer
  return dist !== null && dist > (range + HYST_FT - EPS);
}

async function ensureScheduledOnToken(sourceToken, targetToken, hostBuff) {
  const targetActor = targetToken.actor;
  if (!targetActor) return;
  if (!isItemActivePF1(hostBuff)) return;

  const eligible = await getEligibleActorIds(hostBuff);
  if (!eligible.includes(targetActor.id)) return;

  const range = getAuraRange(hostBuff);
  if (range !== null && range !== 0) {
    const dist = distUnitsGridRule(sourceToken, targetToken);
    if (dist === null) return;
    if (!shouldApply(range, dist)) return;
  }

  // Debounce APPLY at the edge
  const flipKey = `apply:${sourceToken.actor.id}:${hostBuff.name}:${targetActor.id}`;
  if (!canFlip(flipKey)) return;

  await upsertRecipientBuffFromHost(sourceToken, targetActor, hostBuff, range);
}

// ---------- Remove (prune) ----------
async function requestRemove(hostActorId, buffName, targetActorId, reason) {
  const flipKey = `rm:${hostActorId}:${buffName}:${targetActorId}:${reason}`;
  if (!canFlip(flipKey)) return;
  await gmExec.request("deleteGrantedCopyForActor", { hostActorId, buffName, actorId: targetActorId, reason });
}

async function pruneLinkedOnToken(targetToken) {
  const actor = targetToken.actor;
  if (!actor) return;

  const buffItems = actor.items.filter(i => i.type === "buff");
  for (const item of buffItems) {
    const link = await getLink(item);
    if (!link?.sourceActorId || !link?.sourceTokenId) continue;

    const hostActorId = link.sourceActorId;
    const sourceToken = canvas.tokens.get(link.sourceTokenId);

    if (!sourceToken?.actor) {
      await requestRemove(hostActorId, item.name, actor.id, "source missing");
      continue;
    }

    const sourceActor = sourceToken.actor;
    const hostBuff = sourceActor.items.find(i => i.type === "buff" && i.name === item.name);

    if (!hostBuff || !isItemActivePF1(hostBuff)) {
      await requestRemove(hostActorId, item.name, actor.id, "host off");
      continue;
    }

    const eligible = await getEligibleActorIds(hostBuff);
    if (!eligible.includes(actor.id)) {
      await requestRemove(hostActorId, item.name, actor.id, "unscheduled");
      continue;
    }

    const hostRange = getAuraRange(hostBuff);
    const effRange = (hostRange ?? link.range ?? null);

    if (effRange !== null && effRange !== 0) {
      const dist = distUnitsGridRule(sourceToken, targetToken);
      if (dist === null) continue;

      // HYSTERESIS REMOVE HERE
      if (shouldRemove(effRange, dist)) {
        await requestRemove(hostActorId, item.name, actor.id, "out of range");
      }
    }
  }
}

// ---------- Apply to a moved token from all relevant hosts ----------
async function applyToTokenFromAllHostsIfScheduled(targetToken) {
  const targetActor = targetToken?.actor;
  if (!targetActor) return;

  for (const hostToken of canvas.tokens.placeables) {
    if (!hostToken?.actor) continue;
    if (hostToken.id === targetToken.id) continue;

    const hostActor = hostToken.actor;
    const activeBuffs = hostActor.items.filter(i => i.type === "buff" && isItemActivePF1(i));
    if (!activeBuffs.length) continue;

    for (const hostBuff of activeBuffs) {
      const eligible = await getEligibleActorIds(hostBuff);
      if (!eligible.includes(targetActor.id)) continue;

      const range = getAuraRange(hostBuff);
      if (range !== null && range !== 0) {
        const dist = distUnitsGridRule(hostToken, targetToken);
        if (dist === null) continue;
        if (!shouldApply(range, dist)) continue;
      }

      // Debounce APPLY
      const flipKey = `apply:${hostActor.id}:${hostBuff.name}:${targetActor.id}`;
      if (!canFlip(flipKey)) continue;

      await upsertRecipientBuffFromHost(hostToken, targetActor, hostBuff, range);
    }
  }
}

// ---------- Refresh host to its scheduled recipients ----------
async function refreshFromSource(sourceToken) {
  const sourceActor = sourceToken.actor;
  if (!sourceActor) return;

  const buffs = sourceActor.items.filter(i => i.type === "buff" && isItemActivePF1(i));
  for (const hostBuff of buffs) {
    const eligible = await getEligibleActorIds(hostBuff);
    if (!eligible.length) continue;

    for (const actorId of eligible) {
      for (const t of tokensForActorId(actorId)) {
        await pruneLinkedOnToken(t);
        await ensureScheduledOnToken(sourceToken, t, hostBuff);
      }
    }
  }
}

// ---------- Audit ----------
async function auditPruneAll(pruneAllTokens = false) {
  const toks = canvas.tokens.placeables;
  let done = 0;
  for (const t of toks) {
    if (!t?.actor) continue;
    await pruneLinkedOnToken(t);
    done++;
    if (!pruneAllTokens && done >= AUDIT.MAX_TOKENS_PER_TICK) break;
  }
}

async function auditTick() {
  if (!canvas?.ready) return;

  await auditPruneAll(false);

  let refreshed = 0;
  for (const host of canvas.tokens.placeables) {
    if (refreshed >= AUDIT.MAX_HOSTS_PER_TICK) break;
    if (!host?.actor) continue;

    const activeBuffs = host.actor.items.filter(i => i.type === "buff" && isItemActivePF1(i));
    if (!activeBuffs.length) continue;

    let hasSchedule = false;
    for (const b of activeBuffs) {
      const ids = await getEligibleActorIds(b);
      if (ids?.length) { hasSchedule = true; break; }
    }
    if (!hasSchedule) continue;

    await refreshFromSource(host);
    refreshed++;
  }
}

function stopAudit() {
  try {
    const t = game.pf1LinkedBuffs?._auraDistributor?._auditTimer;
    if (t) clearInterval(t);
  } catch (e) {}
  game.pf1LinkedBuffs._auraDistributor._auditTimer = null;
}
function startAudit() {
  stopAudit();
  if (!AUDIT.ENABLED) return;
  game.pf1LinkedBuffs._auraDistributor._auditTimer = setInterval(() => {
    auditTick().catch(e => adConsole("auditTick error", e));
  }, AUDIT.INTERVAL_MS);
}

// ---------- Per-token work queue ----------
const __tokenQueue = new Map();
function enqueueTokenWork(key, fn) {
  const prev = __tokenQueue.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn).catch(e => adConsole("token work error", e));
  __tokenQueue.set(key, next);
  return next;
}

// ---------- Movement watcher via refreshToken (position-change only) ----------
const __lastPos = new Map();
function posKey(token) {
  const d = token.document;
  return `${d.x},${d.y},${d.elevation ?? 0}`;
}
function onTokenMoved(token) {
  enqueueTokenWork(token.id, async () => {
    // moved token might be a recipient
    await pruneLinkedOnToken(token);
    await applyToTokenFromAllHostsIfScheduled(token);

    // moved token might be a host
    await refreshFromSource(token);
  });
}

// ---------- Hooks (safe rerun) ----------
game.pf1LinkedBuffs._auraDistributor = game.pf1LinkedBuffs._auraDistributor || {};
const prev = game.pf1LinkedBuffs._auraDistributor;
if (prev.updateToken) Hooks.off("updateToken", prev.updateToken);
if (prev.refreshToken) Hooks.off("refreshToken", prev.refreshToken);
if (prev.updateItem) Hooks.off("updateItem", prev.updateItem);

const __lastActive = new Map();
function rememberActive(item) { try { __lastActive.set(item.uuid, isItemActivePF1(item)); } catch (e) {} }

// host toggles off (fast path). audit also catches it.
const updateItemHandler = (item) => {
  if (item?.type !== "buff") return;

  const now = isItemActivePF1(item);
  const was = __lastActive.has(item.uuid) ? __lastActive.get(item.uuid) : now;
  __lastActive.set(item.uuid, now);

  if (was === true && now === false) {
    const hostActorId = item.actor?.id;
    if (hostActorId) {
      const flipKey = `hostOff:${hostActorId}:${item.name}:ALL`;
      if (!canFlip(flipKey)) return;
      enqueueTokenWork(flipKey, async () => {
        await gmExec.request("deleteAllGrantedCopiesForHostBuff", { hostActorId, buffName: item.name, reason: "host off" });
      });
    }
  }
};

const updateTokenHandler = (doc, change) => {
  const token = doc?.object;
  if (!token?.actor) return;

  const moved = change && (Object.prototype.hasOwnProperty.call(change, "x") || Object.prototype.hasOwnProperty.call(change, "y") || Object.prototype.hasOwnProperty.call(change, "elevation"));
  if (!moved) return;

  onTokenMoved(token);
};

const refreshTokenHandler = (token) => {
  if (!token?.actor) return;
  const key = posKey(token);
  const last = __lastPos.get(token.id);
  if (last === key) return;   // ignore non-move refresh
  __lastPos.set(token.id, key);
  onTokenMoved(token);
};

Hooks.on("updateItem", updateItemHandler);
Hooks.on("updateToken", updateTokenHandler);
Hooks.on("refreshToken", refreshTokenHandler);

// seed active cache NOW
for (const a of game.actors.contents) for (const i of a.items) if (i.type === "buff") rememberActive(i);

// seed last positions NOW
for (const t of canvas.tokens.placeables) __lastPos.set(t.id, posKey(t));

// Start audit NOW
startAudit();

// ---------- Public API ----------
game.pf1LinkedBuffs.aura = game.pf1LinkedBuffs.aura || {};
game.pf1LinkedBuffs.aura.getAuraRange = getAuraRange;
game.pf1LinkedBuffs.aura.isItemActive = isItemActivePF1;
game.pf1LinkedBuffs.aura.getEligibleActorIds = getEligibleActorIds;
game.pf1LinkedBuffs.aura.scheduleChanged = async (hostToken) => {
  if (!hostToken?.actor) return;
  await refreshFromSource(hostToken);
  await auditPruneAll(true);
};

game.pf1AuraEngineActiveV29 = true;
ui.notifications.info(`AURA DISTRIBUTOR v29 running (boundary fix: remove after range+${HYST_FT}ft; debounce ${FLAP_DEBOUNCE_MS}ms).`);
