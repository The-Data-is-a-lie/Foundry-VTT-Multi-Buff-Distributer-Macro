// =====================================================
// RECIPIENT PICKER — who does each of this host's buffs go to?
// =====================================================
//
// Moved verbatim from the multi-buff-distributor macro. The dialog body, the three recipient
// panels, the target hook and the resize/move bounds machinery are unchanged; what went away is
// everything that only existed because it was a pasted macro:
//
//   * the "AURA DISTRIBUTOR is not running, run it first" precondition — the engine is now part
//     of the same module and cannot be absent;
//   * the inline <style> block, which leaked unscoped selectors (a bare `select {width:100%}`)
//     into every Foundry window; it is styles/picker.css now, scoped to .pf1-buff-picker;
//   * top-level `return`s, which are only legal inside the function wrapper Foundry runs a macro
//     in.

import {
  FLAG_SCOPE, UNTAGGED, eligibleOf, getAuraRange, groupBuffsForPicker, isBuffActive, parseTag,
  sectionsToRender as tagSections,
} from "./aura-buff.js";
import { request, scheduleChanged } from "./reconciler.js";

const BOUNDS_KEY = "multBuffPickerBoundsV27";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/**
 * Open the picker for a host token.
 *
 * @param {Token} [hostToken] the aura host. Defaults to the single controlled token, which is
 *                            what the macro always used, and is still the only rule: a host is
 *                            exactly one token, because the schedule is written onto ITS buffs.
 */
export async function openPicker(hostToken = null) {
  if (!hostToken) {
    if (canvas.tokens.controlled.length !== 1) {
      ui.notifications.warn("Select exactly ONE host token (yellow border).");
      return;
    }
    hostToken = canvas.tokens.controlled[0];
  }

  let hostActor = hostToken.actor;
  if (!hostActor) {
    ui.notifications.warn("That token has no actor.");
    return;
  }

  function uniq(arr) { return Array.from(new Set(arr)); }
  function actorById(id) { return game.actors.get(id); }
  function actorName(id) { return actorById(id)?.name ?? `(Missing Actor: ${id})`; }
  function sceneActorIdsExcludingHost() {
    return uniq(canvas.tokens.placeables.map(t => t?.actor?.id).filter(id => id && id !== hostActor.id));
  }

  // Every buff this host could distribute, grouped by tag, with the scheduled ones pulled out.
  // The old list ANDed three rules — has a tag, name resembles the token, name does not contain
  // "counter" — and anything failing any of them was simply absent, with no way to reach it. In
  // the live world that hid four of the six live schedules, including one with eight recipients
  // that therefore could not be revoked. Chips replace the AND: the same buffs are shown by
  // default, and everything else is one click away.
  const grouping = groupBuffsForPicker(hostActor, hostToken);
  const hostBuffs = grouping.groups.filter(g => !g.always).flatMap(g => g.buffs);
  const activeChips = new Set(grouping.preselected);
  let buffQuery = "";

  function sectionsToRender() {
    const out = [];

    // THE INVARIANT. Anything with a live schedule is rendered first and unconditionally —
    // chips off, search text that matches nothing, does not matter. The picker is the only way
    // to revoke a distribution, so a filter that can hide one is a trapdoor. Keeping it here
    // rather than inside tagSections() is what makes it impossible to filter away by accident.
    if (grouping.scheduled.length) {
      out.push({ title: "SCHEDULED", always: true, buffs: grouping.scheduled });
    }
    out.push(...tagSections(grouping, activeChips, buffQuery));
    return out;
  }

  function getEligibleActorIds(buff) {
    return eligibleOf(buff);
  }

  function metaLine(buff) {
    let range = getAuraRange(buff);
    let rangeText = range === null ? "no range" : (range === 0 ? "∞" : `${range} ft`);
    let activeText = isBuffActive(buff) ? "HOST ON" : "HOST OFF";
    let icon = range === null ? "" : "📡";
    // The recipient count is what makes the SCHEDULED section actionable: it says how many
    // people are actually holding a copy of this right now.
    let n = (stagedByBuffId.get(buff.id) ?? new Set()).size;
    let toText = n ? ` • → ${n} recipient${n === 1 ? "" : "s"}` : "";
    return `${icon} ${activeText} • ${rangeText}${toText}`;
  }

  // selection sets
  let manualSelected = new Set();
  let targetSelected = new Set();
  function currentTargetActorIds() {
    return uniq([...game.user.targets].map(t => t?.actor?.id).filter(Boolean)).filter(id => id !== hostActor.id);
  }
  function effectiveSelectedIds() { return uniq([...manualSelected, ...targetSelected]); }

  // staging from persisted flags
  let stagedByBuffId = new Map();
  // What was on disk when the dialog opened, so a save can write only what actually changed.
  // The list is now every distributable buff on the actor rather than the three or four the old
  // name filter let through, and blindly writing all of them would stamp `eligibleActors: []`
  // onto buffs that never had the flag — turning every buff on the sheet into a host buff with
  // an empty schedule.
  let originalByBuffId = new Map();
  for (let b of hostBuffs) {
    const ids = getEligibleActorIds(b);
    stagedByBuffId.set(b.id, new Set(ids));
    originalByBuffId.set(b.id, ids);
  }
  let removedPairs = []; // {buffName, actorId}

  function stagedScheduledUnion() {
    let all = [];
    for (let set of stagedByBuffId.values()) all.push(...set);
    return uniq(all).filter(id => id !== hostActor.id);
  }
  function actorHasBuffStaged(actorId, buffId) {
    let set = stagedByBuffId.get(buffId) || new Set();
    return set.has(actorId);
  }
  function selectedBuffState(buffId, selectedIds) {
    let set = stagedByBuffId.get(buffId) || new Set();
    let some = selectedIds.some(id => set.has(id));
    let all = selectedIds.length > 0 && selectedIds.every(id => set.has(id));
    return { some, all };
  }

  function arraysEqualAsSet(a, b) {
    let A = new Set(a); let B = new Set(b);
    if (A.size !== B.size) return false;
    for (let x of A) if (!B.has(x)) return false;
    return true;
  }

  // Returns the number of things that failed, so the caller can say what actually happened
  // instead of announcing "Save complete." either way.
  async function saveSchedulesVerified() {
    let failures = 0;

    for (let b of hostBuffs) {
      let eligibleIds = Array.from(stagedByBuffId.get(b.id) || new Set());
      if (arraysEqualAsSet(originalByBuffId.get(b.id) ?? [], eligibleIds)) continue;   // untouched

      // setSchedule resolves with the schedule AS READ BACK by the GM that wrote it. That is
      // what makes verification identical for every user: this used to be guarded by `if
      // (game.user.isGM)`, with a comment conceding that a player's immediate readback "will
      // often see stale data" — so for a player, the branch that checked the save never ran.
      let readBack;
      try {
        readBack = await request("setSchedule", {
          hostActorId: hostActor.id,
          buffId: b.id,
          eligibleIds
        });
      } catch (e) {
        failures++;
        ui.notifications.error(`FAILED saving schedule for "${b.name}": ${e?.message ?? e}`);
        continue;
      }

      if (!arraysEqualAsSet(readBack ?? [], eligibleIds)) {
        failures++;
        ui.notifications.error(`Schedule did NOT persist on "${b.name}". Saved=${eligibleIds.length}, ReadBack=${(readBack ?? []).length}.`);
      } else {
        originalByBuffId.set(b.id, eligibleIds);   // this is the new on-disk state
      }
    }

    for (let { buffName, actorId } of removedPairs) {
      try {
        await request("unschedule", { hostActorId: hostActor.id, buffName, actorId });
      } catch (e) {
        failures++;
        ui.notifications.error(`FAILED removing "${buffName}" from ${actorName(actorId)}: ${e?.message ?? e}`);
      }
    }
    removedPairs.length = 0;

    try {
      await scheduleChanged({ hostTokenId: hostToken.id });
    } catch (e) {
      failures++;
      ui.notifications.error(`Apply failed: ${e?.message ?? e}`);
    }

    return failures;
  }

  // ---------------- DIALOG ----------------
  let savedBounds = null;
  try { savedBounds = await game.user.getFlag(FLAG_SCOPE, BOUNDS_KEY); } catch (e) {}

  let start = {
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
      try { await game.user.setFlag(FLAG_SCOPE, BOUNDS_KEY, bounds); } catch (e) {}
    }, 250);
  }

  let setDirty = () => {};
  let renderAll = () => {};
  let snapUIState = () => ({});
  let restoreUIState = () => {};

  let dlg = new Dialog({
    title: `Buff Distributor — ${hostActor.name}`,
    content: `
    <form>
      <div class="pf1-buff-picker">
        <div class="panel">
          <div class="sectionTitle"><span>Select Recipients</span><span class="pill">targets auto-add</span></div>

          <div class="grid3">
            <div>
              <div class="sectionTitle" style="margin-bottom:6px;"><span>Search All Actors</span><span class="pill" id="searchCount">0</span></div>
              <input id="actorSearch" type="text" placeholder="Type actor name..." style="width:100%;" autocomplete="off"/>
              <div id="searchResults" class="scroll" style="margin-top:8px;"></div>

              <hr style="margin:10px 0;"/>

              <div class="sectionTitle" style="margin-bottom:6px;"><span>Scheduled Recipients</span><span class="pill" id="scheduledCount">0</span></div>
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
              <div class="sectionTitle" style="margin-bottom:6px;"><span>Selected Actors</span><span class="pill" id="selectedCount">0</span></div>
              <div id="selectedList" class="scroll"></div>
              <div class="btnRow">
                <button type="button" id="clearManual">Clear Manual</button>
                <button type="button" id="clearAllSelection">Clear All</button>
              </div>
            </div>

            <div>
              <div class="sectionTitle" style="margin-bottom:6px;"><span>Actors on Scene</span><span class="pill" id="sceneCount">0</span></div>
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
            <span>Schedule for Selected Actors</span>
            <span><span class="pill" id="buffCount">0 buffs</span> <span class="pill" id="dirtyPill">saved</span></span>
          </div>
          <div class="chipRow" id="chipRow"></div>
          <input id="buffSearch" type="text" placeholder="Filter buffs by name..." style="width:100%; margin-bottom:8px;" autocomplete="off"/>
          <div id="togglePane"></div>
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

      let $win = html.closest(".app.window-app");
      let winEl = $win?.[0];
      if (winEl) {
        try {
          let pos = { width: start.w, height: start.h };
          if (start.x !== null) pos.left = start.x;
          if (start.y !== null) pos.top = start.y;
          dlg.setPosition(pos);
        } catch (e) {}
        winEl.style.resize = "both";
        winEl.style.overflow = "auto";

        try {
          resizeObserver = new ResizeObserver(() => {
            let rect = winEl.getBoundingClientRect();
            debounceSaveBounds({ w: Math.round(rect.width), h: Math.round(rect.height), x: Math.round(rect.left), y: Math.round(rect.top) });
          });
          resizeObserver.observe(winEl);
        } catch (e) {}

        try {
          moveObserver = new MutationObserver(() => {
            let rect = winEl.getBoundingClientRect();
            debounceSaveBounds({ w: Math.round(rect.width), h: Math.round(rect.height), x: Math.round(rect.left), y: Math.round(rect.top) });
          });
          moveObserver.observe(winEl, { attributes: true, attributeFilter: ["style"] });
        } catch (e) {}
      }

      let $actorSearch = html.find("#actorSearch");
      let $searchResults = html.find("#searchResults");
      let $searchCount = html.find("#searchCount");

      let $scheduledCount = html.find("#scheduledCount");
      let $scheduledSelect = html.find("#scheduledSelect");
      let $selectTargetBtn = html.find("#selectTargetBtn");
      let $removeTargetBtn = html.find("#removeTargetBtn");

      let $selectedList = html.find("#selectedList");
      let $selectedCount = html.find("#selectedCount");

      let $sceneList = html.find("#sceneList");
      let $sceneCount = html.find("#sceneCount");

      let $togglePane = html.find("#togglePane");
      let $dirtyPill = html.find("#dirtyPill");
      let $chipRow = html.find("#chipRow");
      let $buffSearch = html.find("#buffSearch");
      let $buffCount = html.find("#buffCount");

      let $refreshLists = html.find("#refreshLists");
      let $refreshScene = html.find("#refreshScene");
      let $addSceneToSelection = html.find("#addSceneToSelection");
      let $clearManual = html.find("#clearManual");
      let $clearTargetsOnly = html.find("#clearTargetsOnly");
      let $clearAllSelection = html.find("#clearAllSelection");

      let $saveStayBtn = html.find("#saveStayBtn");
      let $saveCloseBtn = html.find("#saveCloseBtn");

      setDirty = (val) => {
        $dirtyPill.text(val ? "unsaved" : "saved");
        $dirtyPill.css("opacity", val ? "1" : "0.7");
      };

      snapUIState = () => {
        let grab = (sel) => html.find(sel)?.[0]?.scrollTop ?? 0;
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
        let set = (sel, v) => { let el = html.find(sel)?.[0]; if (el) el.scrollTop = v ?? 0; };
        set("#searchResults", state?.scroll?.searchResults);
        set("#selectedList", state?.scroll?.selectedList);
        set("#sceneList", state?.scroll?.sceneList);
        set(".toggleScroll", state?.scroll?.toggleScroll);
        if (state?.scheduledValue !== undefined && state?.scheduledValue !== null) $scheduledSelect.val(state.scheduledValue);
      };

      function syncTargetsIntoSelection() {
        let ids = currentTargetActorIds();
        targetSelected.clear();
        ids.forEach(id => targetSelected.add(id));
      }

      function bindRowClicks($container, clickFn) {
        $container.find(".row").off("click").on("click", (ev) => {
          let id = ev.currentTarget.dataset.actorid;
          clickFn(id);
          renderAll(true);
        });
      }

      function computeScheduledDropdownIds() {
        return uniq([...stagedScheduledUnion(), ...effectiveSelectedIds()])
          .filter(id => id !== hostActor.id)
          .sort((a, b) => actorName(a).localeCompare(actorName(b)));
      }

      function renderScheduledDropdown() {
        let ids = computeScheduledDropdownIds();
        $scheduledCount.text(ids.length);

        let current = $scheduledSelect.val();
        let options = ids.map(id => `<option value="${id}">${actorName(id)}</option>`).join("");
        $scheduledSelect.html(options || `<option value="">(none)</option>`);
        if (current && ids.includes(current)) $scheduledSelect.val(current);
        else if (ids.length) $scheduledSelect.val(ids[0]);
      }

      function renderSearch() {
        let q = ($actorSearch.val() ?? "").toString().trim().toLowerCase();
        if (!q) {
          $searchResults.html(`<div class="muted">Type to search all actors.</div>`);
          $searchCount.text("0");
          return;
        }
        let matches = game.actors.contents
          .filter(a => a?.id && a.id !== hostActor.id)
          .filter(a => (a.name ?? "").toLowerCase().includes(q))
          .slice(0, 80);

        $searchCount.text(matches.length);
        let selectedSet = new Set(effectiveSelectedIds());
        $searchResults.html(matches.map(a => `<div class="row ${selectedSet.has(a.id) ? "sel" : ""}" data-actorid="${a.id}"><span>${a.name}</span></div>`).join("") || `<div class="muted">No matches.</div>`);
        bindRowClicks($searchResults, (id) => { manualSelected.has(id) ? manualSelected.delete(id) : manualSelected.add(id); });
      }

      function renderScene() {
        let ids = sceneActorIdsExcludingHost();
        $sceneCount.text(ids.length);
        let selectedSet = new Set(effectiveSelectedIds());
        $sceneList.html(ids.map(id => `<div class="row ${selectedSet.has(id) ? "sel" : ""}" data-actorid="${id}"><span>${actorName(id)}</span></div>`).join("") || `<div class="muted">None.</div>`);
        bindRowClicks($sceneList, (id) => { manualSelected.has(id) ? manualSelected.delete(id) : manualSelected.add(id); });
      }

      function renderSelectedList() {
        let ids = effectiveSelectedIds();
        $selectedCount.text(ids.length);
        // One badge per buff currently listed below, not per buff on the actor — with the name
        // filter gone a host can easily have thirty, and a row of thirty badges says nothing.
        const badgeBuffs = sectionsToRender().flatMap(s => s.buffs);
        $selectedList.html(ids.map(id => {
          let badges = badgeBuffs.map(b => {
            let on = actorHasBuffStaged(id, b.id);
            let tag = parseTag(b.name) ?? "BUFF";
            return `<span class="badge ${on ? "" : "off"}" title="${esc(b.name)}">${esc(tag)}</span>`;
          }).join("");
          return `<div class="row sel" data-actorid="${id}"><span>${actorName(id)}</span><span class="badgeRow">${badges}</span></div>`;
        }).join("") || `<div class="muted">None selected.</div>`);
        bindRowClicks($selectedList, (id) => { manualSelected.delete(id); });
      }

      function renderChips() {
        $buffCount.text(`${grouping.total} buff${grouping.total === 1 ? "" : "s"}`);
        if (!grouping.chips.length) { $chipRow.html(""); return; }
        $chipRow.html(grouping.chips.map(c => {
          const on = activeChips.has(c.tag);
          const badge = c.scheduled ? `<span class="chipDot" title="${c.scheduled} scheduled"></span>` : "";
          return `<button type="button" class="chip ${on ? "on" : ""}" data-tag="${esc(c.tag)}">`
            + `${esc(c.tag)} <span class="chipCount">${c.count}</span>${badge}</button>`;
        }).join(""));

        $chipRow.find(".chip").off("click").on("click", (ev) => {
          const tag = ev.currentTarget.dataset.tag;
          activeChips.has(tag) ? activeChips.delete(tag) : activeChips.add(tag);
          renderAll(true);
        });
      }

      function renderTogglePane() {
        const ids = effectiveSelectedIds();
        const sections = sectionsToRender();

        if (!grouping.total) {
          // An empty state, not a closed dialog: the old picker warned and refused to open at
          // all if its three-rule filter matched nothing, which told you nothing about why.
          $togglePane.html(`<div class="muted">${esc(hostActor.name)} has no buffs that can be `
            + `distributed. Add a buff to this actor, then reopen this window.</div>`);
          return;
        }
        if (!sections.length) {
          // Two different situations, and telling them apart is the whole point. No chip on is
          // what an untagged-only character opens to — say which chip to click rather than
          // implying there is nothing here.
          $togglePane.html(`<div class="muted">${activeChips.size
            ? `No buffs match the selected tags and search. Anything already scheduled would still be listed here.`
            : `No tag is selected. Click a chip above — including <b>${esc(UNTAGGED)}</b> — to show its buffs.`
          }</div>`);
          return;
        }

        const hint = ids.length ? "" :
          `<div class="muted" style="margin-bottom:6px;">Select one or more actors above (or target them) to schedule these.</div>`;

        const body = sections.map(sec => {
          const rows = sec.buffs.map(buff => {
            const { some, all } = selectedBuffState(buff.id, ids);
            const tag = parseTag(buff.name);
            return `
              <label class="tog">
                <input type="checkbox" class="multiToggle" data-buffid="${buff.id}"
                       ${all ? "checked" : ""} ${ids.length ? "" : "disabled"}/>
                <div style="flex:1;">
                  <div>${esc(buff.name)}</div>
                  <div class="muted">${metaLine(buff)}${some && !all ? " • (partial)" : ""}</div>
                </div>
                ${tag ? `<span class="badge">${esc(tag)}</span>` : ""}
              </label>
            `;
          }).join("");
          const note = sec.always
            ? `<span class="pill" title="Always shown, whatever the tags and search say">always shown</span>`
            : "";
          return `<div class="buffSection"><div class="buffSectionTitle"><span>${esc(sec.title)}</span>${note}</div>${rows}</div>`;
        }).join("");

        $togglePane.html(`${hint}<div class="toggleScroll">${body}</div>`);

        $togglePane.find(".multiToggle").each((_, el) => {
          let buffId = el.dataset.buffid;
          let { some, all } = selectedBuffState(buffId, ids);
          el.indeterminate = some && !all;
        });

        $togglePane.find(".multiToggle").off("change").on("change", (ev) => {
          let buffId = ev.currentTarget.dataset.buffid;
          let buff = hostActor.items.get(buffId);
          if (!buff) return;

          let state = snapUIState();
          let selectedIds = effectiveSelectedIds();
          let stagedSet = stagedByBuffId.get(buffId) || new Set();
          let { all } = selectedBuffState(buffId, selectedIds);

          if (all) {
            selectedIds.forEach(id => { if (stagedSet.has(id)) { stagedSet.delete(id); removedPairs.push({ buffName: buff.name, actorId: id }); } });
          } else {
            selectedIds.forEach(id => stagedSet.add(id));
          }

          stagedByBuffId.set(buffId, stagedSet);
          setDirty(true);
          renderAll(true, state);
        });
      }

      renderAll = (preserve = false, savedState = null) => {
        let state = preserve ? (savedState || snapUIState()) : null;
        renderScheduledDropdown();
        renderSearch();
        renderSelectedList();
        renderScene();
        renderChips();
        renderTogglePane();
        if (preserve && state) setTimeout(() => restoreUIState(state), 0);
      };

      // scheduled buttons
      $selectTargetBtn.on("click", () => { let id = $scheduledSelect.val(); if (id) { manualSelected.add(id); renderAll(true); } });
      $removeTargetBtn.on("click", () => {
        let id = $scheduledSelect.val();
        if (!id) return;
        for (let buff of hostBuffs) {
          let set = stagedByBuffId.get(buff.id) || new Set();
          if (set.has(id)) { set.delete(id); stagedByBuffId.set(buff.id, set); removedPairs.push({ buffName: buff.name, actorId: id }); }
        }
        manualSelected.delete(id);
        setDirty(true);
        renderAll(true);
      });

      // other
      $refreshLists.on("click", () => renderAll(true));
      $refreshScene.on("click", () => renderAll(true));
      $addSceneToSelection.on("click", () => { for (let id of sceneActorIdsExcludingHost()) manualSelected.add(id); renderAll(true); });
      $clearManual.on("click", () => { manualSelected.clear(); renderAll(true); });
      $clearTargetsOnly.on("click", () => { targetSelected.clear(); renderAll(true); });
      $clearAllSelection.on("click", () => { manualSelected.clear(); targetSelected.clear(); renderAll(true); });
      $actorSearch.on("input", () => renderAll(true));
      $buffSearch.on("input", () => { buffQuery = ($buffSearch.val() ?? "").toString(); renderAll(true); });

      async function doSave(closeAfter) {
        let state = snapUIState();
        $saveStayBtn.prop("disabled", true);
        $saveCloseBtn.prop("disabled", true);
        try {
          const failures = await saveSchedulesVerified();
          renderAll(true, state);
          if (failures) {
            // Leave it dirty and open: there is unsaved intent still sitting in the dialog, and
            // closing on a failure is how a distribution goes missing without anyone noticing.
            ui.notifications.warn(`Save finished with ${failures} problem(s) — see the errors above.`);
          } else {
            setDirty(false);
            ui.notifications.info("Save complete.");
            if (closeAfter) dlg.close();
          }
        } finally {
          try { $saveStayBtn.prop("disabled", false); $saveCloseBtn.prop("disabled", false); } catch (e) {}
        }
      }

      $saveStayBtn.on("click", () => doSave(false));
      $saveCloseBtn.on("click", () => doSave(true));

      // init
      syncTargetsIntoSelection();
      setDirty(false);
      targetHookFn = (user, token, targeted) => {
        if (user?.id !== game.user.id) return;
        let aid = token?.actor?.id;
        if (!aid || aid === hostActor.id) return;
        targeted ? targetSelected.add(aid) : targetSelected.delete(aid);
        renderAll(true);
      };
      Hooks.on("targetToken", targetHookFn);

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
  return dlg;
}
