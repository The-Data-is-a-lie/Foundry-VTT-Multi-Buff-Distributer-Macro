// ===================================================
// MULT-BUFF PICKER v35 — paired with AURA DISTRIBUTOR v29
// Change vs v34:
//  - Buff list ordering now matches the host sheet order via item.sort (ascending)
//  - Tie-breaker by name for stability
// ===================================================

const TAE_SCOPE = "world";
const TAE_KEY_ELIGIBLE = "taeEligibleActors";

// Engine gate (v29)
if (!game.pf1AuraEngineActiveV29 || !game.pf1LinkedBuffs?.gmExec?.request || !game.pf1LinkedBuffs?.aura?.scheduleChanged) {
  ui.notifications.warn("AURA DISTRIBUTOR v29 is not running. Run AURA DISTRIBUTOR first.");
  return;
}

if (canvas.tokens.controlled.length !== 1) {
  ui.notifications.warn("Select exactly ONE host token (yellow border).");
  return;
}

const hostToken = canvas.tokens.controlled[0];
const hostActor = hostToken.actor;

// Only buffs with an (ALLCAPS) tag somewhere in the name, e.g. "(TAD)"
const TAG_RE = /\([A-Z]+\)/;

// IMPORTANT: sort by sheet order
// Foundry stores sheet drag/drop order in item.sort (ascending top->bottom)
const hostBuffs = hostActor.items
  .filter(i => i.type === "buff" && TAG_RE.test(i.name ?? ""))
  .sort((a, b) => (Number(a.sort ?? 0) - Number(b.sort ?? 0)) || String(a.name ?? "").localeCompare(String(b.name ?? "")));

if (!hostBuffs.length) {
  ui.notifications.warn('No host buffs found with an (ALLCAPS) tag in the name, e.g. "(TAD) Aura Name".');
  return;
}

function uniq(arr) { return Array.from(new Set(arr)); }
function actorById(id) { return game.actors.get(id); }
function actorName(id) { return actorById(id)?.name ?? `(Missing Actor: ${id})`; }

function currentTargetActorIds() {
  return uniq([...game.user.targets].map(t => t?.actor?.id).filter(Boolean)).filter(id => id !== hostActor.id);
}
function sceneActorIdsExcludingHost() {
  return uniq(canvas.tokens.placeables.map(t => t?.actor?.id).filter(id => id && id !== hostActor.id));
}

async function getEligibleActorIds(buff) {
  const ids = await buff.getFlag(TAE_SCOPE, TAE_KEY_ELIGIBLE);
  return Array.isArray(ids) ? ids : [];
}

function arraysEqualAsSet(a, b) {
  const A = new Set(a); const B = new Set(b);
  if (A.size !== B.size) return false;
  for (const x of A) if (!B.has(x)) return false;
  return true;
}

function getAuraRange(buff) { return game.pf1LinkedBuffs.aura.getAuraRange(buff); }
function isHostActive(buff) { return game.pf1LinkedBuffs.aura.isItemActive(buff); }

function metaLine(buff) {
  const range = getAuraRange(buff);
  const rangeText = range === null ? "no range" : (range === 0 ? "∞" : `${range} ft`);
  const activeText = isHostActive(buff) ? "HOST ON" : "HOST OFF";
  const icon = range === null ? "" : "📡";
  return `${icon} ${activeText} • ${rangeText}`;
}

// ----------- State -----------
const manualSelected = new Set();
const targetSelected = new Set();
function effectiveSelectedIds() { return uniq([...manualSelected, ...targetSelected]); }

// staged schedules per buffId
const stagedByBuffId = new Map();
for (const b of hostBuffs) stagedByBuffId.set(b.id, new Set(await getEligibleActorIds(b)));

// removal requests after save
const removedPairs = []; // { buffName, actorId }

// ----------- Bounds persistence -----------
const FLAG_SCOPE = "world";
const FLAG_KEY = "multBuffPickerBoundsV35";
let savedBounds = null;
try { savedBounds = await game.user.getFlag(FLAG_SCOPE, FLAG_KEY); } catch (e) {}

const start = {
  w: Number(savedBounds?.w) > 200 ? Number(savedBounds.w) : 1200,
  h: Number(savedBounds?.h) > 200 ? Number(savedBounds.h) : 900,
  x: Number.isFinite(savedBounds?.x) ? Number(savedBounds.x) : null,
  y: Number.isFinite(savedBounds?.y) ? Number(savedBounds.y) : null
};

let targetHookFn = null;
let resizeObserver = null;
let moveObserver = null;
let saveTimer = null;

function debounceSaveBounds(bounds) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try { await game.user.setFlag(FLAG_SCOPE, FLAG_KEY, bounds); } catch (e) {}
  }, 250);
}

async function saveSchedulesVerified() {
  // persist schedules to host buff flags
  for (const b of hostBuffs) {
    const eligibleIds = Array.from(stagedByBuffId.get(b.id) || new Set());

    const res = await game.pf1LinkedBuffs.gmExec.request("updateHostBuffEligible", {
      hostActorId: hostActor.id,
      buffId: b.id,
      eligibleIds
    });

    if (!res?.ok) {
      ui.notifications.error(`FAILED saving schedule for "${b.name}": ${res?.error ?? "unknown error"}`);
      continue;
    }

    // verify readback
    const freshActor = game.actors.get(hostActor.id);
    const freshBuff = freshActor?.items?.get(b.id);
    const readBack = Array.isArray(await freshBuff?.getFlag(TAE_SCOPE, TAE_KEY_ELIGIBLE))
      ? await freshBuff.getFlag(TAE_SCOPE, TAE_KEY_ELIGIBLE)
      : [];

    if (!arraysEqualAsSet(readBack, eligibleIds)) {
      ui.notifications.error(`Schedule did NOT persist on "${b.name}". Saved=${eligibleIds.length}, ReadBack=${readBack.length}.`);
    }
  }

  // delete removed pairs
  for (const { buffName, actorId } of removedPairs) {
    await game.pf1LinkedBuffs.gmExec.request("deleteGrantedCopyForActor", {
      hostActorId: hostActor.id,
      buffName,
      actorId,
      reason: "unscheduled"
    });
  }
  removedPairs.length = 0;

  // tell engine to recompute
  const res2 = await game.pf1LinkedBuffs.gmExec.request("scheduleChanged", { hostTokenId: hostToken.id });
  if (!res2?.ok) ui.notifications.error(`Apply failed: ${res2?.error ?? "unknown error"}`);
}

// ----------- UI helpers -----------
let setDirty = () => {};
let renderAll = () => {};
let snapUIState = () => ({});
let restoreUIState = () => {};

function computeScheduledDropdownIds() {
  const all = [];
  for (const set of stagedByBuffId.values()) all.push(...set);
  return uniq([...all, ...effectiveSelectedIds()])
    .filter(id => id !== hostActor.id)
    .sort((a, b) => actorName(a).localeCompare(actorName(b)));
}

const dlg = new Dialog({
  title: `MULT-BUFF PICKER v35 — ${hostActor.name}`,
  content: `
  <form>
    <style>
      .mbp-root { min-height: 460px; display:flex; flex-direction:column; gap:10px; }
      .panel { border:1px solid var(--color-border-light-primary); padding:10px; border-radius:10px; }
      .muted { opacity:.75; font-size:0.9em; }
      .grid3 { display:grid; grid-template-columns: 1fr 1fr 1fr; gap:12px; align-items:start; }
      .sectionTitle { font-weight:600; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; }
      .pill { display:inline-block; padding:2px 8px; border-radius:999px; border:1px solid rgba(255,255,255,0.18); opacity:.85; font-size:0.85em; }
      .scroll { max-height: 240px; overflow:auto; padding-right:6px; }
      .row { padding:7px 8px; border-radius:8px; cursor:pointer; display:flex; justify-content:space-between; gap:8px; }
      .row:hover { background: rgba(255,255,255,0.06); }
      .row.sel { background: rgba(255,255,255,0.14); outline: 1px solid rgba(255,255,255,0.18); }
      .btnRow { display:flex; gap:8px; flex-wrap:wrap; margin-top:8px; }
      .btnRow button { flex: 1; }
      .toggleScroll { max-height: 520px; overflow:auto; padding-right:6px; }
      .tog { display:flex; gap:10px; align-items:flex-start; padding:8px 6px; border-radius:8px; }
      .tog:hover { background: rgba(255,255,255,0.05); }
      .badgeRow { display:flex; gap:4px; flex-wrap:wrap; justify-content:flex-end; }
      .badge { font-size: 0.72em; padding: 2px 6px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.18); opacity: 0.9; white-space: nowrap; }
      .badge.off { opacity: 0.35; }
      .selectLine { display:flex; gap:8px; align-items:center; }
      select { width: 100%; }
      .footerBar { display:flex; gap:10px; justify-content:flex-end; padding:10px; border:1px solid var(--color-border-light-primary); border-radius:10px; }
      .footerBar button { min-width: 160px; }
      @media (min-height: 700px) { .scroll{max-height:320px;} .toggleScroll{max-height:720px;} }
    </style>

    <div class="mbp-root">
      <div class="panel">
        <div class="sectionTitle"><span>Select Recipients</span><span class="pill">targets auto-add</span></div>

        <div class="grid3">
          <div>
            <div class="sectionTitle" style="margin-bottom:6px;">
              <span>Search All Actors</span><span class="pill" id="searchCount">0</span>
            </div>
            <input id="actorSearch" type="text" placeholder="Type actor name..." style="width:100%;" autocomplete="off"/>
            <div id="searchResults" class="scroll" style="margin-top:8px;"></div>

            <hr style="margin:10px 0;"/>

            <div class="sectionTitle" style="margin-bottom:6px;">
              <span>Scheduled Recipients</span><span class="pill" id="scheduledCount">0</span>
            </div>
            <div class="selectLine"><select id="scheduledSelect"></select></div>

            <div class="btnRow">
              <button type="button" id="selectTargetBtn">Select Target</button>
              <button type="button" id="removeTargetBtn">Remove Target</button>
            </div>

            <div class="btnRow">
              <button type="button" id="refreshLists">Refresh</button>
              <button type="button" id="clearTargetsOnly">Clear Targets</button>
            </div>
          </div>

          <div>
            <div class="sectionTitle" style="margin-bottom:6px;">
              <span>Selected Actors</span><span class="pill" id="selectedCount">0</span>
            </div>
            <div id="selectedList" class="scroll"></div>

            <div class="btnRow">
              <button type="button" id="clearManual">Clear Manual</button>
              <button type="button" id="clearAllSelection">Clear All</button>
            </div>
          </div>

          <div>
            <div class="sectionTitle" style="margin-bottom:6px;">
              <span>Actors on Scene</span><span class="pill" id="sceneCount">0</span>
            </div>
            <div id="sceneList" class="scroll"></div>

            <div class="btnRow">
              <button type="button" id="refreshScene">Refresh</button>
              <button type="button" id="addSceneToSelection">Add All</button>
            </div>
          </div>
        </div>
      </div>

      <div class="panel">
        <div class="sectionTitle">
          <span>Schedule for Selected Actors</span><span class="pill" id="dirtyPill">saved</span>
        </div>
        <div id="togglePane" class="muted">Select one or more actors above (or target them).</div>
      </div>

      <div class="footerBar">
        <button type="button" id="saveStayBtn">Save</button>
        <button type="button" id="saveCloseBtn">Save and Close</button>
      </div>
    </div>
  </form>
  `,
  buttons: {},
  render: (html) => {
    html.find("form").on("submit", (e) => { e.preventDefault(); e.stopPropagation(); return false; });

    const $win = html.closest(".app.window-app");
    const winEl = $win?.[0];
    if (winEl) {
      try {
        const pos = { width: start.w, height: start.h };
        if (start.x !== null) pos.left = start.x;
        if (start.y !== null) pos.top = start.y;
        dlg.setPosition(pos);
      } catch (e) {}

      winEl.style.resize = "both";
      winEl.style.overflow = "auto";

      try {
        resizeObserver = new ResizeObserver(() => {
          const rect = winEl.getBoundingClientRect();
          debounceSaveBounds({ w: Math.round(rect.width), h: Math.round(rect.height), x: Math.round(rect.left), y: Math.round(rect.top) });
        });
        resizeObserver.observe(winEl);
      } catch (e) {}

      try {
        moveObserver = new MutationObserver(() => {
          const rect = winEl.getBoundingClientRect();
          debounceSaveBounds({ w: Math.round(rect.width), h: Math.round(rect.height), x: Math.round(rect.left), y: Math.round(rect.top) });
        });
        moveObserver.observe(winEl, { attributes: true, attributeFilter: ["style"] });
      } catch (e) {}
    }

    const $actorSearch = html.find("#actorSearch");
    const $searchResults = html.find("#searchResults");
    const $searchCount = html.find("#searchCount");

    const $scheduledCount = html.find("#scheduledCount");
    const $scheduledSelect = html.find("#scheduledSelect");

    const $selectedList = html.find("#selectedList");
    const $selectedCount = html.find("#selectedCount");

    const $sceneList = html.find("#sceneList");
    const $sceneCount = html.find("#sceneCount");

    const $togglePane = html.find("#togglePane");
    const $dirtyPill = html.find("#dirtyPill");

    const $saveStayBtn = html.find("#saveStayBtn");
    const $saveCloseBtn = html.find("#saveCloseBtn");

    setDirty = (val) => {
      $dirtyPill.text(val ? "unsaved" : "saved");
      $dirtyPill.css("opacity", val ? "1" : "0.7");
    };

    snapUIState = () => {
      const grab = (sel) => html.find(sel)?.[0]?.scrollTop ?? 0;
      return {
        scroll: {
          searchResults: grab("#searchResults"),
          selectedList: grab("#selectedList"),
          sceneList: grab("#sceneList"),
          toggleScroll: grab(".toggleScroll")
        },
        scheduledValue: $scheduledSelect.val()
      };
    };

    restoreUIState = (state) => {
      const set = (sel, v) => { const el = html.find(sel)?.[0]; if (el) el.scrollTop = v ?? 0; };
      set("#searchResults", state?.scroll?.searchResults);
      set("#selectedList", state?.scroll?.selectedList);
      set("#sceneList", state?.scroll?.sceneList);
      set(".toggleScroll", state?.scroll?.toggleScroll);
      if (state?.scheduledValue !== undefined && state?.scheduledValue !== null) $scheduledSelect.val(state.scheduledValue);
    };

    function syncTargetsIntoSelection() {
      const ids = currentTargetActorIds();
      targetSelected.clear();
      ids.forEach(id => targetSelected.add(id));
    }

    function bindRowClicks($container, clickFn) {
      $container.find(".row").off("click").on("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const id = ev.currentTarget.dataset.actorid;
        clickFn(id);
        renderAll(true);
      });
    }

    function renderScheduledDropdown() {
      const ids = computeScheduledDropdownIds();
      $scheduledCount.text(ids.length);

      const current = $scheduledSelect.val();
      const options = ids.map(id => `<option value="${id}">${actorName(id)}</option>`).join("");
      $scheduledSelect.html(options || `<option value="">(none)</option>`);
      if (current && ids.includes(current)) $scheduledSelect.val(current);
      else if (ids.length) $scheduledSelect.val(ids[0]);
    }

    function renderSearch() {
      const q = ($actorSearch.val() ?? "").toString().trim().toLowerCase();
      if (!q) {
        $searchResults.html(`<div class="muted">Type to search all actors.</div>`);
        $searchCount.text("0");
        return;
      }
      const matches = game.actors.contents
        .filter(a => a?.id && a.id !== hostActor.id)
        .filter(a => (a.name ?? "").toLowerCase().includes(q))
        .slice(0, 80);

      $searchCount.text(matches.length);
      const selectedSet = new Set(effectiveSelectedIds());
      $searchResults.html(
        matches.map(a => `<div class="row ${selectedSet.has(a.id) ? "sel" : ""}" data-actorid="${a.id}"><span>${a.name}</span></div>`).join("")
        || `<div class="muted">No matches.</div>`
      );
      bindRowClicks($searchResults, (id) => { manualSelected.has(id) ? manualSelected.delete(id) : manualSelected.add(id); });
    }

    function renderScene() {
      const ids = sceneActorIdsExcludingHost();
      $sceneCount.text(ids.length);
      const selectedSet = new Set(effectiveSelectedIds());
      $sceneList.html(
        ids.map(id => `<div class="row ${selectedSet.has(id) ? "sel" : ""}" data-actorid="${id}"><span>${actorName(id)}</span></div>`).join("")
        || `<div class="muted">None.</div>`
      );
      bindRowClicks($sceneList, (id) => { manualSelected.has(id) ? manualSelected.delete(id) : manualSelected.add(id); });
    }

    function renderSelectedList() {
      const ids = effectiveSelectedIds();
      $selectedCount.text(ids.length);
      $selectedList.html(
        ids.map(id => {
          const badges = hostBuffs.map(b => {
            const on = (stagedByBuffId.get(b.id) || new Set()).has(id);
            const m = (b.name ?? "").match(/\(([A-Z]+)\)/);
            const tag = m ? m[1] : "BUFF";
            return `<span class="badge ${on ? "" : "off"}" title="${b.name}">${tag}</span>`;
          }).join("");
          return `<div class="row sel" data-actorid="${id}"><span>${actorName(id)}</span><span class="badgeRow">${badges}</span></div>`;
        }).join("")
        || `<div class="muted">None selected.</div>`
      );
      bindRowClicks($selectedList, (id) => { manualSelected.delete(id); });
    }

    function renderTogglePane() {
      const ids = effectiveSelectedIds();
      if (!ids.length) {
        $togglePane.html(`<div class="muted">Select one or more actors above (or target them).</div>`);
        return;
      }

      const toggles = hostBuffs.map(buff => {
        const set = stagedByBuffId.get(buff.id) || new Set();
        const some = ids.some(id => set.has(id));
        const all = ids.length > 0 && ids.every(id => set.has(id));
        return `
          <label class="tog">
            <input type="checkbox" class="multiToggle" data-buffid="${buff.id}" ${all ? "checked" : ""}/>
            <div style="flex:1;">
              <div>${buff.name}</div>
              <div class="muted">${metaLine(buff)}${some && !all ? " • (partial)" : ""}</div>
            </div>
          </label>
        `;
      }).join("");

      $togglePane.html(`<div class="toggleScroll">${toggles}</div>`);

      $togglePane.find(".multiToggle").each((_, el) => {
        const buffId = el.dataset.buffid;
        const set = stagedByBuffId.get(buffId) || new Set();
        const some = ids.some(id => set.has(id));
        const all = ids.length > 0 && ids.every(id => set.has(id));
        el.indeterminate = some && !all;
      });

      $togglePane.find(".multiToggle").off("change").on("change", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();

        const buffId = ev.currentTarget.dataset.buffid;
        const buff = hostActor.items.get(buffId);
        if (!buff) return;

        const state = snapUIState();
        const selectedIds = effectiveSelectedIds();
        const stagedSet = stagedByBuffId.get(buffId) || new Set();
        const allHave = selectedIds.length > 0 && selectedIds.every(id => stagedSet.has(id));

        if (allHave) {
          selectedIds.forEach(id => {
            if (stagedSet.has(id)) {
              stagedSet.delete(id);
              removedPairs.push({ buffName: buff.name, actorId: id });
            }
          });
        } else {
          selectedIds.forEach(id => stagedSet.add(id));
        }

        stagedByBuffId.set(buffId, stagedSet);
        setDirty(true);
        renderAll(true, state);
      });
    }

    renderAll = (preserve = false, savedState = null) => {
      const state = preserve ? (savedState || snapUIState()) : null;
      renderScheduledDropdown();
      renderSearch();
      renderSelectedList();
      renderScene();
      renderTogglePane();
      if (preserve && state) setTimeout(() => restoreUIState(state), 0);
    };

    // Buttons
    html.find("#selectTargetBtn").on("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      const id = $scheduledSelect.val();
      if (id) { manualSelected.add(id); renderAll(true); }
    });

    html.find("#removeTargetBtn").on("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      const id = $scheduledSelect.val();
      if (!id) return;

      for (const buff of hostBuffs) {
        const set = stagedByBuffId.get(buff.id) || new Set();
        if (set.has(id)) {
          set.delete(id);
          stagedByBuffId.set(buff.id, set);
          removedPairs.push({ buffName: buff.name, actorId: id });
        }
      }
      manualSelected.delete(id);
      targetSelected.delete(id);
      setDirty(true);
      renderAll(true);
    });

    html.find("#refreshLists").on("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); renderAll(true); });
    html.find("#refreshScene").on("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); renderAll(true); });

    html.find("#addSceneToSelection").on("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      for (const id of sceneActorIdsExcludingHost()) manualSelected.add(id);
      renderAll(true);
    });

    html.find("#clearManual").on("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); manualSelected.clear(); renderAll(true); });
    html.find("#clearTargetsOnly").on("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); targetSelected.clear(); renderAll(true); });
    html.find("#clearAllSelection").on("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); manualSelected.clear(); targetSelected.clear(); renderAll(true); });

    $actorSearch.on("input", () => renderAll(true));

    async function doSave(closeAfter) {
      const state = snapUIState();
      $saveStayBtn.prop("disabled", true);
      $saveCloseBtn.prop("disabled", true);
      try {
        await saveSchedulesVerified();
        setDirty(false);
        renderAll(true, state);
        ui.notifications.info("Save complete.");
        if (closeAfter) dlg.close();
      } finally {
        try { $saveStayBtn.prop("disabled", false); $saveCloseBtn.prop("disabled", false); } catch (e) {}
      }
    }

    $saveStayBtn.on("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); doSave(false); });
    $saveCloseBtn.on("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); doSave(true); });

    // Auto-add currently targeted actors into selection
    syncTargetsIntoSelection();

    // Hook: target changes update selection
    targetHookFn = (user, token, targeted) => {
      if (user?.id !== game.user.id) return;
      const aid = token?.actor?.id;
      if (!aid || aid === hostActor.id) return;
      targeted ? targetSelected.add(aid) : targetSelected.delete(aid);
      renderAll(true);
    };
    Hooks.on("targetToken", targetHookFn);

    setDirty(false);
    renderAll(false);
  },
  close: () => {
    if (targetHookFn) { Hooks.off("targetToken", targetHookFn); targetHookFn = null; }
    if (resizeObserver) { try { resizeObserver.disconnect(); } catch (e) {} resizeObserver = null; }
    if (moveObserver) { try { moveObserver.disconnect(); } catch (e) {} moveObserver = null; }
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  }
}, { width: start.w, height: start.h, resizable: true });

dlg.render(true);
