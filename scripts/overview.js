// =====================================================
// LIVE SCHEDULES — everything this module is currently distributing
// =====================================================
//
// The backstop that makes "a distribution can never become invisible" true rather than merely
// intended. The picker shows one host at a time and depends on you knowing which host to look
// at; this shows the whole world in one list, and every row can be revoked from here.
//
// It is a READ MODEL over the same walk the write side uses: liveSchedules() reuses
// allActors()/allCopyHolders() from the reconciler, so what the panel reports and what
// cleanupOrphans acts on can never disagree.

import { eligibleOf, getAuraRange, hostBuffsOf, isBuffActive, linkOf, parseTag } from "./aura-buff.js";
import { allActors, allCopyHolders } from "./reconciler.js";
import { applySchedule } from "./schedule-writes.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/**
 * Every host buff in the world with somebody scheduled on it.
 *
 * @returns {{schedules: Array, grantedCopies: number}} `schedules` rows carry the host, the buff,
 *   its range and active state, the scheduled recipients, and `live` — how many granted copies
 *   are actually out there right now. A schedule whose `live` is 0 while the host is on usually
 *   means every recipient is out of range, which is the question people actually ask.
 */
export function liveSchedules() {
  // Count the copies that exist, keyed the way the engine identifies them: source actor + name.
  const liveByKey = new Map();
  let grantedCopies = 0;
  for (const actor of allCopyHolders()) {
    for (const item of actor.items) {
      const link = linkOf(item);
      if (!link) continue;
      grantedCopies++;
      const key = `${link.sourceActorId}|${item.name}`;
      liveByKey.set(key, (liveByKey.get(key) ?? 0) + 1);
    }
  }

  const schedules = [];
  for (const actor of allActors()) {
    // hostBuffsOf applies the same exclusions the picker's list does — a generated counter is not
    // a schedule, and a copy this actor received is somebody else's schedule seen from the far
    // end. Shared rather than re-checked here, so the panel and the picker can never disagree
    // about what counts as distributable.
    for (const item of hostBuffsOf(actor)) {
      const eligible = eligibleOf(item);
      if (!eligible.length) continue;

      schedules.push({
        hostActorId: actor.id,
        hostName: actor.name,
        buffId: item.id,
        buffName: item.name,
        tag: parseTag(item.name),
        range: getAuraRange(item),
        active: isBuffActive(item),
        recipients: eligible.map(id => ({ id, name: game.actors.get(id)?.name ?? `(missing: ${id})` })),
        live: liveByKey.get(`${actor.id}|${item.name}`) ?? 0,
      });
    }
  }

  schedules.sort((a, b) => a.hostName.localeCompare(b.hostName) || a.buffName.localeCompare(b.buffName));
  return { schedules, grantedCopies };
}

/**
 * Revoke outright: clear each host buff's recipient list, then remove the copies those lists had
 * handed out. Expressed as the same intents the picker's Save produces — an empty schedule plus one
 * removal per recipient — so it runs the identical verified write sequence, and a revoke that did
 * not actually land is reported rather than assumed away.
 *
 * Takes a LIST of rows: one for a single schedule, all of them for a unified bundle. Every row in a
 * group shares a host, so they travel as one batch.
 */
function revokeRows(rows) {
  return applySchedule(rows[0].hostActorId, {
    setSchedule: rows.map(r => ({ buffId: r.buffId, buffName: r.buffName, eligibleIds: [] })),
    unschedule: rows.flatMap(r => r.recipients.map(x => ({ buffName: r.buffName, actorId: x.id }))),
  });
}

const recipientName = (rows, actorId) => {
  for (const row of rows) {
    const hit = row.recipients.find(r => r.id === actorId);
    if (hit) return hit.name;
  }
  return `(missing: ${actorId})`;
};

function describeRevokeError(err, rows) {
  switch (err.kind) {
    case "save":
      return `FAILED clearing the schedule on "${err.buffName}": ${err.message}`;
    case "verify":
      return `The schedule on "${err.buffName}" did NOT clear — ${err.readBack} recipient(s) are still on it.`;
    case "remove":
      return `FAILED removing "${err.buffName}" from ${recipientName(rows, err.actorId)}: ${err.message}`;
    default:
      return `The schedule was cleared, but the reconcile pass failed: ${err.message}`;
  }
}

function rangeText(range) {
  if (range === null) return "—";
  return range === 0 ? "∞" : `${range} ft`;
}

/** GM-only. Opened from the module's settings and from api.openOverview(). */
export function openOverview() {
  if (!game.user.isGM) {
    ui.notifications.warn("The aura schedules overview is GM-only.");
    return;
  }

  let dlg = null;

  const body = () => {
    const { schedules, grantedCopies } = liveSchedules();
    if (!schedules.length) {
      return `<div class="pf1-buff-overview"><p class="muted">Nothing is being distributed right now.</p></div>`;
    }

    const rows = schedules.map((s, i) => `
      <tr>
        <td>${esc(s.hostName)}</td>
        <td>
          ${esc(s.buffName)}
          <div class="muted">${s.active ? "HOST ON" : "HOST OFF"}${s.tag ? ` • ${esc(s.tag)}` : ""}</div>
        </td>
        <td class="num">${rangeText(s.range)}</td>
        <td class="num" title="${esc(s.recipients.map(r => r.name).join(", "))}">${s.recipients.length}</td>
        <td class="num" title="granted copies live right now">${s.live}</td>
        <td class="num"><button type="button" class="revokeBtn" data-idx="${i}" title="Clear this schedule and remove its granted copies">✕</button></td>
      </tr>
    `).join("");

    return `
      <div class="pf1-buff-overview">
        <table>
          <thead>
            <tr><th>Host</th><th>Buff</th><th class="num">Range</th><th class="num">Scheduled</th><th class="num">Live</th><th class="num"></th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
        <p class="muted summary">${schedules.length} schedule${schedules.length === 1 ? "" : "s"}
           • ${grantedCopies} granted cop${grantedCopies === 1 ? "y" : "ies"} live</p>
      </div>
    `;
  };

  dlg = new Dialog({
    title: "Buff Distributor — live schedules",
    content: body(),
    buttons: {
      refresh: { label: "Refresh", callback: () => { openOverview(); return false; } },
      close: { label: "Close" },
    },
    default: "close",
    render: (html) => {
      html.find(".revokeBtn").on("click", async (ev) => {
        ev.preventDefault();
        const row = liveSchedules().schedules[Number(ev.currentTarget.dataset.idx)];
        if (!row) return;
        const rows = [row];
        const ok = await Dialog.confirm({
          title: "Revoke this distribution?",
          content: `<p>Stop distributing <b>${esc(row.buffName)}</b> from <b>${esc(row.hostName)}</b> `
            + `to ${row.recipients.length} character(s), and remove the copies they are holding?</p>`,
        });
        if (!ok) return;
        const btn = ev.currentTarget;
        btn.disabled = true;
        try {
          const { failures, errors } = await revokeRows(rows);
          if (failures) {
            // Stay open on a failure. Closing the panel here is how a distribution that is still
            // live disappears from the one screen that would have shown it.
            btn.disabled = false;
            for (const err of errors) ui.notifications.error(describeRevokeError(err, rows));
            return;
          }
          ui.notifications.info(`Revoked "${row.buffName}" from ${row.recipients.length} character(s).`);
          dlg.close();
          openOverview();
        } catch (e) {
          btn.disabled = false;
          ui.notifications.error(`Revoke failed: ${e?.message ?? e}`);
        }
      });
    },
  }, { width: 700, resizable: true });

  dlg.render(true);
  return dlg;
}
