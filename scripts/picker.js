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
  FLAG_SCOPE, UNTAGGED, UNTAGGED_LABEL, getAuraRange, groupBuffsForPicker, isBuffActive, parseTag,
  sectionsToRender as tagSections, tagLabel,
} from "./aura-buff.js";
import { bundlesForPicker } from "./bundles.js";
import { describeUnresolved, unresolvedChanges } from "./derive.js";
import { rollDataFor } from "./roll-eval.js";
import { createStaging } from "./schedule-staging.js";
import { applySchedule } from "./schedule-writes.js";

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

  // Bundles from pf1-buff-bundles, if it is installed and this actor has any. A bundle is a way to
  // pick several buffs at once and nothing more: assigning one writes the same schedule onto each
  // member, and each member keeps radiating at its own `Aura Range:`. Members are ALSO listed
  // individually below, so nothing can hide inside a bundle row.
  const bundles = bundlesForPicker(hostActor);

  // Chips are built from the BUFFS' tags, so a bundle tagged with something no buff carries would
  // have no chip to switch on and could never be shown — a distributable thing you cannot reach,
  // which is the one outcome this picker does not allow. Bundles therefore join the chip row on
  // the same terms, and count towards it.
  const chips = grouping.chips.map(c => ({ ...c }));
  for (const b of bundles) {
    const tag = b.tag ?? UNTAGGED;
    const existing = chips.find(c => c.tag === tag);
    if (existing) { existing.count += 1; continue; }
    chips.push({ tag, count: 1, scheduled: 0 });
    // A tag only a bundle carries starts ON. Untagged buffs are hidden by default because there
    // is a long tail of them on every sheet; bundles are few and deliberately made, and a chip
    // switched off would be the only clue that the bundle behind it exists.
    if (tag !== UNTAGGED) activeChips.add(tag);
  }
  chips.sort((a, b) => {
    if (a.tag === UNTAGGED) return 1;
    if (b.tag === UNTAGGED) return -1;
    return a.tag.localeCompare(b.tag);
  });

  // All the staged-versus-on-disk arithmetic, and the only thing that decides which documents a
  // save writes. Lives in its own pure module so it can be tested without a Dialog.
  const staging = createStaging(hostBuffs);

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

  function metaLine(buff) {
    let range = getAuraRange(buff);
    let rangeText = range === null ? "no range" : (range === 0 ? "∞" : `${range} ft`);
    let activeText = isBuffActive(buff) ? "HOST ON" : "HOST OFF";
    let icon = range === null ? "" : "📡";
    // The recipient count is what makes the SCHEDULED section actionable: it says how many
    // people are actually holding a copy of this right now.
    let n = staging.stagedIds(buff.id).length;
    let toText = n ? ` • → ${n} recipient${n === 1 ? "" : "s"}` : "";
    // An @path this host cannot resolve is handed to the recipient intact, and PF1 computes it
    // from THEIR stats — a wrong number that looks entirely right on the sheet. It is the only
    // failure here that is invisible, so it gets said out loud. It never blocks a save.
    //
    // The count is of REFERENCES, and the tooltip names them: a count alone says something is
    // wrong without saying what, which is exactly how a mistyped `@abilties` survives unnoticed
    // for as long as it takes someone to compare two sheets by hand.
    let bad = unresolvedByBuff.get(buff.id) ?? [];
    let refs = bad.reduce((sum, u) => sum + u.paths.length, 0);
    let warnText = refs
      ? ` • <span class="bad" title="${esc(describeUnresolved(bad))}">⚠ ${refs} reference${refs === 1 ? "" : "s"} will use the recipient's stats</span>`
      : "";
    return `${icon} ${activeText} • ${rangeText}${toText}${warnText}`;
  }

  // Which buffs carry a reference this host cannot resolve. Computed ONCE per opening, not per
  // render: renderTogglePane re-runs on every chip click and every selection change, the host's
  // buffs do not change underneath an open dialog, and this is advisory — a stale reading costs
  // nothing. Roll data comes from each buff, since PF1 resolves a change against the ITEM's roll
  // data and that is the only place @item.* exists.
  //
  // The full result is kept, not just its length: the tooltip needs the paths and their
  // suggestions, and re-deriving those per render is the cost this map exists to avoid.
  const unresolvedByBuff = new Map();
  for (const buff of [...hostBuffs, ...grouping.scheduled]) {
    if (unresolvedByBuff.has(buff.id)) continue;
    unresolvedByBuff.set(buff.id, unresolvedChanges(buff, rollDataFor(buff, hostActor)));
  }

  // A bundle has no range of its own — its members each keep theirs — so the row lists the
  // distinct ones rather than inventing a single number. The rangeless are counted separately
  // because they are the case that surprises: a member with no `Aura Range:` line skips the
  // distance check entirely and reaches every scheduled character anywhere on the scene.
  function bundleMeta(bundle) {
    const parts = [`${bundle.total} buff${bundle.total === 1 ? "" : "s"}`];
    const ranges = bundle.ranges.map(r => (r === 0 ? "∞" : `${r} ft`));
    if (ranges.length) parts.push(ranges.join(", "));
    if (bundle.rangeless) parts.push(`⚠ ${bundle.rangeless} with no range (scene-wide)`);
    if (bundle.skipped.length) parts.push(`${bundle.skipped.length} cannot be distributed`);
    return parts.join(" • ");
  }

  // Bundles obey the chips and the search box on exactly the same terms as buffs: the tag comes
  // from the bundle's own name through parseTag, and an untagged bundle sits in the UNTAGGED chip.
  function visibleBundles() {
    const q = buffQuery.trim().toLowerCase();
    return bundles.filter(b =>
      activeChips.has(b.tag ?? UNTAGGED) && (!q || b.name.toLowerCase().includes(q)));
  }

  // selection sets
  let manualSelected = new Set();
  let targetSelected = new Set();
  function currentTargetActorIds() {
    return uniq([...game.user.targets].map(t => t?.actor?.id).filter(Boolean)).filter(id => id !== hostActor.id);
  }
  function effectiveSelectedIds() { return uniq([...manualSelected, ...targetSelected]); }

  // The wording lives here rather than in schedule-writes.js because "removing X from Y" needs a
  // recipient name, and resolving an actor id to a name is the dialog's job.
  function describeError(err) {
    switch (err.kind) {
      case "save":
        return `FAILED saving schedule for "${err.buffName}": ${err.message}`;
      case "verify":
        return `Schedule did NOT persist on "${err.buffName}". Saved=${err.sent}, ReadBack=${err.readBack}.`;
      case "remove":
        return `FAILED removing "${err.buffName}" from ${actorName(err.actorId)}: ${err.message}`;
      default:
        return `Apply failed: ${err.message}`;
    }
  }

  // Returns the number of things that failed, so the caller can say what actually happened
  // instead of announcing "Save complete." either way. The sequence itself — write, check the
  // read-back, remove, reconcile — is in schedule-writes.js; the panel's revoke button runs the
  // identical one, which is the point of it living there.
  async function saveSchedulesVerified() {
    // Computed once, up front, from the current staged state — never accumulated as the user
    // clicks. A buff toggled off and back on before saving produces no intents at all.
    const { failures, saved, errors } = await applySchedule(
      hostActor.id, staging.diff(), { hostTokenId: hostToken.id });

    // Only a CONFIRMED write becomes the new on-disk state. A schedule that failed to persist
    // stays staged, so the dialog remains dirty and the next save tries it again.
    for (const { buffId, eligibleIds } of saved) staging.markSaved(buffId, eligibleIds);

    for (const err of errors) ui.notifications.error(describeError(err));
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
            </div>

            <div>
              <div class="sectionTitle" style="margin-bottom:6px;"><span>Selected Actors</span><span class="pill" id="selectedCount">0</span></div>
              <div id="selectedList" class="scroll"></div>
              <div class="btnRow">
                <button type="button" id="clearAllSelection">Clear All</button>
              </div>
            </div>

            <div>
              <div class="sectionTitle" style="margin-bottom:6px;"><span>Actors on Scene</span><span class="pill" id="sceneCount">0</span></div>
              <div id="sceneList" class="scroll"></div>
              <div class="btnRow">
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

      let $addSceneToSelection = html.find("#addSceneToSelection");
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
        return uniq([...staging.stagedUnion(), ...effectiveSelectedIds()])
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
            let on = staging.isStaged(b.id, id);
            let tag = parseTag(b.name) ?? "BUFF";
            return `<span class="badge ${on ? "" : "off"}" title="${esc(b.name)}">${esc(tag)}</span>`;
          }).join("");
          return `<div class="row sel" data-actorid="${id}"><span>${actorName(id)}</span><span class="badgeRow">${badges}</span></div>`;
        }).join("") || `<div class="muted">None selected.</div>`);
        // BOTH sets. A row click used to drop the actor from `manualSelected` alone, so an actor
        // who arrived here by being targeted could not be removed by clicking the very row that
        // lists them — the click silently did nothing and they stayed. This list shows the union,
        // so clicking a row means "not this one", whichever set put them there.
        bindRowClicks($selectedList, (id) => { manualSelected.delete(id); targetSelected.delete(id); });
      }

      function renderChips() {
        $buffCount.text(`${grouping.total} buff${grouping.total === 1 ? "" : "s"}`
          + (bundles.length ? ` • ${bundles.length} bundle${bundles.length === 1 ? "" : "s"}` : ""));
        if (!chips.length) { $chipRow.html(""); return; }
        $chipRow.html(chips.map(c => {
          const on = activeChips.has(c.tag);
          const badge = c.scheduled ? `<span class="chipDot" title="${c.scheduled} scheduled"></span>` : "";
          // The chip is KEYED by the raw tag and LABELLED by tagLabel: `data-tag` has to round-trip
          // back into activeChips, which holds sentinels, while the face of the button should not
          // be the only lowercase thing in the row.
          //
          // The title says which of the two a chip is. They can coexist — a buff named
          // `(UNTAGGED) Foo` earns a real tag chip of its own, sitting beside the no-tag bucket and
          // reading the same — and the tooltip is what tells them apart without giving the common
          // case a label nobody needed explained.
          const what = c.tag === UNTAGGED
            ? "Buffs with no (TAG) in their name"
            : `Buffs tagged (${c.tag})`;
          return `<button type="button" class="chip ${on ? "on" : ""}" data-tag="${esc(c.tag)}" title="${esc(what)}">`
            + `${esc(tagLabel(c.tag))} <span class="chipCount">${c.count}</span>${badge}</button>`;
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
        const shownBundles = visibleBundles();

        if (!grouping.total) {
          // An empty state, not a closed dialog: the old picker warned and refused to open at
          // all if its three-rule filter matched nothing, which told you nothing about why.
          $togglePane.html(`<div class="muted">${esc(hostActor.name)} has no buffs that can be `
            + `distributed. Add a buff to this actor, then reopen this window.</div>`);
          return;
        }
        if (!sections.length && !shownBundles.length) {
          // Two different situations, and telling them apart is the whole point. No chip on is
          // what an untagged-only character opens to — say which chip to click rather than
          // implying there is nothing here.
          $togglePane.html(`<div class="muted">${activeChips.size
            ? `No buffs match the selected tags and search. Anything already scheduled would still be listed here.`
            : `No tag is selected. Click a chip above — including <b>${esc(UNTAGGED_LABEL)}</b> — to show its buffs.`
          }</div>`);
          return;
        }

        const hint = ids.length ? "" :
          `<div class="muted" style="margin-bottom:6px;">Select one or more actors above (or target them) to schedule these.</div>`;

        const body = sections.map(sec => {
          const rows = sec.buffs.map(buff => {
            const { some, all } = staging.selectedBuffState(buff.id, ids);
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
          return `<div class="buffSection"><div class="buffSectionTitle"><span>${esc(tagLabel(sec.title))}</span>${note}</div>${rows}</div>`;
        }).join("");

        // Bundles first. Their members are still listed individually in the sections below — the
        // duplication is deliberate, because a buff that can only be reached through a bundle row
        // is a buff that can be hidden, and that is the trapdoor this picker exists to close.
        const bundleRows = shownBundles.map(b => {
          const memberIds = b.members.map(m => m.id);
          const { some, all } = staging.selectedBundleState(memberIds, ids);
          return `
            <label class="tog">
              <input type="checkbox" class="bundleToggle" data-bundleid="${esc(b.id)}"
                     ${all ? "checked" : ""} ${ids.length && memberIds.length ? "" : "disabled"}/>
              <div style="flex:1;">
                <div>${esc(b.name)}</div>
                <div class="muted">${esc(bundleMeta(b))}${some && !all ? " • (partial)" : ""}</div>
              </div>
              ${b.tag ? `<span class="badge">${esc(b.tag)}</span>` : ""}
            </label>
          `;
        }).join("");
        const bundleSection = shownBundles.length
          ? `<div class="buffSection"><div class="buffSectionTitle"><span>BUNDLES</span>`
            + `<span class="pill" title="Assigning a bundle schedules every buff in it. Each one keeps its own aura range.">`
            + `members also listed below</span></div>${bundleRows}</div>`
          : "";

        $togglePane.html(`${hint}<div class="toggleScroll">${bundleSection}${body}</div>`);

        $togglePane.find(".bundleToggle").each((_, el) => {
          const b = bundles.find(x => x.id === el.dataset.bundleid);
          if (!b) return;
          const { some, all } = staging.selectedBundleState(b.members.map(m => m.id), ids);
          el.indeterminate = some && !all;
        });

        $togglePane.find(".bundleToggle").off("change").on("change", (ev) => {
          const b = bundles.find(x => x.id === ev.currentTarget.dataset.bundleid);
          if (!b) return;
          const memberIds = b.members.map(m => m.id);
          const selected = effectiveSelectedIds();
          const state = snapUIState();
          // The direction is decided ONCE for the whole bundle and then forced onto every member.
          // Toggling members individually would let each pick its own direction from its own
          // state, so a partial bundle would scatter instead of converging.
          const { all } = staging.selectedBundleState(memberIds, selected);
          for (const id of memberIds) staging.setForSelection(id, selected, !all);
          setDirty(true);
          renderAll(true, state);
        });

        $togglePane.find(".multiToggle").each((_, el) => {
          let buffId = el.dataset.buffid;
          let { some, all } = staging.selectedBuffState(buffId, ids);
          el.indeterminate = some && !all;
        });

        $togglePane.find(".multiToggle").off("change").on("change", (ev) => {
          let buffId = ev.currentTarget.dataset.buffid;
          let state = snapUIState();
          staging.toggleForSelection(buffId, effectiveSelectedIds());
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
        staging.removeActorEverywhere(id);
        manualSelected.delete(id);
        setDirty(true);
        renderAll(true);
      });

      // other
      $addSceneToSelection.on("click", () => { for (let id of sceneActorIdsExcludingHost()) manualSelected.add(id); renderAll(true); });
      // The one bulk clear. There used to be a "Clear Manual" and a "Clear Targets" beside it,
      // one per selection set — but the Selected Actors list shows the UNION and never says which
      // set an actor came from, so neither button's effect could be predicted from the screen: an
      // actor sitting in both sets stayed put and the click read as broken. Removing one actor is
      // a row click; removing all of them is this.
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
