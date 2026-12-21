<script>
  import { tick } from "svelte";

  let {
    summary,
    open = $bindable(false),
    onToggle = null,
    onSetNotePiiAction,
    onSetAllNotePiiActions,
    onResetNotePiiAction,
    onResetNoteDefaultsForPath,
    onResetAllNotePiiActions
  } = $props();

  const panelId = $props.id();
  let selectedNote = $state("");
  let configureOpen = $state(false);
  let configureEl = $state(null);
  let blinkingRuleId = $state("");
  let blinkTimer = null;
  let noteSearch = $state("");
  let noteMenuOpen = $state(false);
  let noteHighlight = $state(0);

  const MAX_VISIBLE_NOTES = 50;

  const filteredNotes = $derived.by(() => {
    const notes = summary?.availableNotes || [];
    const query = noteSearch.trim().toLowerCase();
    if (!query) return notes;
    return notes.filter(path => path.toLowerCase().includes(query));
  });

  const visibleNotes = $derived(filteredNotes.slice(0, MAX_VISIBLE_NOTES));

  function openNoteMenu() {
    noteSearch = "";
    noteHighlight = Math.max(0, visibleNotes.indexOf(activeSelection));
    noteMenuOpen = true;
  }

  function selectNote(path) {
    selectedNote = path;
    noteSearch = "";
    noteMenuOpen = false;
  }

  function onNoteSearchKeydown(event) {
    if (!noteMenuOpen && (event.key === "ArrowDown" || event.key === "Enter")) {
      event.preventDefault();
      openNoteMenu();
      return;
    }
    if (!noteMenuOpen) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (visibleNotes.length) noteHighlight = (noteHighlight + 1) % visibleNotes.length;
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (visibleNotes.length) noteHighlight = (noteHighlight - 1 + visibleNotes.length) % visibleNotes.length;
    } else if (event.key === "Enter") {
      event.preventDefault();
      const chosen = visibleNotes[noteHighlight] || visibleNotes[0];
      if (chosen) selectNote(chosen);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      noteMenuOpen = false;
      noteSearch = "";
    }
  }

  async function openRuleInConfigure(path, ruleId = "") {
    selectedNote = path;
    configureOpen = true;
    blinkingRuleId = "";
    if (blinkTimer) clearTimeout(blinkTimer);
    await tick();
    if (!configureEl) return;
    const target = ruleId
      ? configureEl.querySelector(`[data-rule-id="${CSS.escape(ruleId)}"]`)
      : configureEl;
    target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    const select = ruleId ? target?.querySelector("select") : null;
    select?.focus();
    if (ruleId) {
      blinkingRuleId = ruleId;
      blinkTimer = setTimeout(() => { blinkingRuleId = ""; blinkTimer = null; }, 1600);
    }
  }

  const activeSelection = $derived.by(() => {
    const notes = summary?.availableNotes || [];
    if (selectedNote && notes.includes(selectedNote)) return selectedNote;
    return summary?.activeNotePath || summary?.notes?.[0]?.path || notes[0] || "";
  });

  const selectedNoteEntry = $derived(
    (summary?.notes || []).find(note => note.path === activeSelection) || null
  );

  const selectedRuleMap = $derived(
    new Map((selectedNoteEntry?.rules || []).map(rule => [rule.ruleId, rule.action]))
  );

  const extraSelectedRules = $derived.by(() => {
    const known = new Set((summary?.availableRules || []).map(rule => rule.id));
    return (selectedNoteEntry?.rules || []).filter(rule => !known.has(rule.ruleId));
  });

  function actionLabel(action) {
    if (action === "allow") return "Allow";
    if (action === "redact") return "Redact";
    if (action === "block") return "Block";
    return "Ask";
  }

  function actionClass(action) {
    if (action === "allow") return "allow";
    if (action === "block") return "deny";
    if (action === "redact") return "override";
    return "ask";
  }

  function toggle() {
    if (onToggle) onToggle();
    open = !open;
  }

  function close() {
    open = false;
  }

  function onKeydown(event) {
    if (event.key === "Escape" && open) {
      if (noteMenuOpen) {
        event.stopPropagation();
        noteMenuOpen = false;
        noteSearch = "";
        return;
      }
      event.stopPropagation();
      close();
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

{#if !open}
  <div class="note-defaults-collapsed">
    <button
      type="button"
      class="note-defaults-toggle"
      aria-expanded="false"
      aria-controls={panelId}
      onclick={toggle}
    >
      <span class="chevron" aria-hidden="true">▸</span>
      <span class="toggle-title">Privacy scanner decisions</span>
      <span class="summary-pills">
        {#if summary?.noteCount}
          <span class="pill">{summary.noteCount} note{summary.noteCount === 1 ? "" : "s"}</span>
          {#if summary.counts.allow}<span class="pill allow">Allow {summary.counts.allow}</span>{/if}
          {#if summary.counts.redact}<span class="pill override">Redact {summary.counts.redact}</span>{/if}
          {#if summary.counts.block}<span class="pill deny">Block {summary.counts.block}</span>{/if}
        {:else}
          <span class="pill">None</span>
        {/if}
      </span>
    </button>
  </div>
{:else}
  <div class="note-defaults-scrim" aria-hidden="true" onclick={close}></div>
  <section
    id={panelId}
    class="note-defaults-drawer"
    aria-label="Privacy scanner decisions"
  >
    <div class="drawer-header">
      <button
        type="button"
        class="note-defaults-toggle expanded"
        aria-expanded="true"
        aria-controls={panelId}
        onclick={close}
      >
        <span class="chevron" aria-hidden="true">▾</span>
        <span class="toggle-title">Privacy scanner decisions</span>
        <span class="summary-pills">
          {#if summary?.noteCount}
            <span class="pill">{summary.noteCount} note{summary.noteCount === 1 ? "" : "s"}</span>
          {/if}
        </span>
      </button>
      <button type="button" class="collapse-btn" onclick={close}>Collapse</button>
    </div>

    <div class="drawer-body">
      <div class="overview-card">
        <div class="overview-row">
          <div class="overview-item">
            <span class="overview-label">Privacy scan</span>
            <span class="pill {summary.piiScanEnabled ? 'allow' : 'ask'}">{summary.piiScanEnabled ? "On" : "Off"}</span>
          </div>
          <div class="overview-item">
            <span class="overview-label">Saved defaults</span>
            <span class="pill">{summary.ruleCount} rule{summary.ruleCount === 1 ? "" : "s"} across {summary.noteCount} note{summary.noteCount === 1 ? "" : "s"}</span>
          </div>
        </div>
        {#if summary.ruleCount > 0}
          <div class="overview-controls">
            <button type="button" class="reset-all-btn" onclick={onResetAllNotePiiActions}>
              Reset all note defaults ({summary.ruleCount})
            </button>
          </div>
        {/if}
        <p class="muted">
          Per-note privacy defaults are remembered across restarts for this chat session. Allow defaults automatically reset if the note is modified.
        </p>
      </div>

      <div class="saved-notes-card">
        <div class="section-heading">
          <strong>Configured decisions</strong>
          <span class="muted">{summary.notes.length} note{summary.notes.length === 1 ? "" : "s"}</span>
        </div>
        {#if summary.notes.length}
          <div class="note-list">
            {#each summary.notes as note (note.path)}
              <div class="note-card" class:selected={configureOpen && note.path === activeSelection}>
                <div class="note-card-header">
                  <button
                    type="button"
                    class="note-link"
                    onclick={() => openRuleInConfigure(note.path)}
                  >
                    <code class="note-path">{note.path}</code>
                  </button>
                  <button
                    type="button"
                    class="reset-btn"
                    onclick={() => onResetNoteDefaultsForPath(note.path)}
                  >
                    Reset note
                  </button>
                </div>
                <div class="saved-rule-pills">
                  {#each note.rules as rule (rule.ruleId)}
                    <button
                      type="button"
                      class="pill pill-btn {actionClass(rule.action)}"
                      title="Edit {rule.ruleName} for {note.path}"
                      onclick={() => openRuleInConfigure(note.path, rule.ruleId)}
                    >
                      {rule.ruleName}: {actionLabel(rule.action)}
                    </button>
                  {/each}
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <p class="muted empty-saved">No notes configured. If you'd like to configure a note, use the configurer below.</p>
        {/if}
      </div>

      <div class="configure-card" bind:this={configureEl}>
        <button
          type="button"
          class="configure-toggle"
          aria-expanded={configureOpen}
          onclick={() => { configureOpen = !configureOpen; }}
        >
          <span class="chevron" aria-hidden="true">{configureOpen ? "▾" : "▸"}</span>
          <strong>Configure note defaults</strong>
          {#if activeSelection}
            <span class="muted configure-meta">{activeSelection} · {selectedNoteEntry?.rules.length || 0} saved</span>
          {/if}
        </button>

        {#if configureOpen}
          <div class="configure-body">
            {#if summary.availableNotes?.length}
              <div class="note-combobox">
                <div class="note-picker-row">
                  <input
                    type="text"
                    class="note-search"
                    role="combobox"
                    aria-label="Search and select note for privacy defaults"
                    aria-expanded={noteMenuOpen}
                    aria-controls="{panelId}-notes"
                    aria-autocomplete="list"
                    placeholder="Search notes…"
                    value={noteMenuOpen ? noteSearch : activeSelection}
                    onfocus={openNoteMenu}
                    oninput={e => { noteSearch = e.currentTarget.value; noteMenuOpen = true; noteHighlight = 0; }}
                    onkeydown={onNoteSearchKeydown}
                    onblur={() => { noteMenuOpen = false; noteSearch = ""; }}
                  />
                  <button
                    type="button"
                    class="note-dropdown-btn"
                    aria-label="Toggle note list"
                    onmousedown={e => e.preventDefault()}
                    onclick={() => { if (noteMenuOpen) { noteMenuOpen = false; noteSearch = ""; } else openNoteMenu(); }}
                  >
                    {noteMenuOpen ? "▴" : "▾"}
                  </button>
                </div>
                {#if noteMenuOpen}
                  <div id="{panelId}-notes" class="note-menu" role="listbox" aria-label="Vault notes">
                    {#each visibleNotes as path, idx (path)}
                      {@const savedCount = summary.notes.find(n => n.path === path)?.rules.length || 0}
                      <button
                        type="button"
                        role="option"
                        aria-selected={path === activeSelection}
                        class="note-option"
                        class:highlighted={idx === noteHighlight}
                        class:current={path === activeSelection}
                        onmousedown={e => e.preventDefault()}
                        onclick={() => selectNote(path)}
                      >
                        <span class="note-option-path">{path}</span>
                        <span class="note-option-badges">
                          {#if path === summary.activeNotePath}<span class="pill allow">active</span>{/if}
                          {#if savedCount}<span class="pill override">{savedCount} saved</span>{/if}
                        </span>
                      </button>
                    {:else}
                      <div class="note-empty muted">No matching notes.</div>
                    {/each}
                    {#if filteredNotes.length > MAX_VISIBLE_NOTES}
                      <div class="note-empty muted">Showing first {MAX_VISIBLE_NOTES} of {filteredNotes.length} matches — keep typing to narrow.</div>
                    {/if}
                  </div>
                {/if}
              </div>
              {#if activeSelection}
                <div class="bulk-actions">
                  <button type="button" class="reset-btn" onclick={() => onSetAllNotePiiActions(activeSelection, "redact")}>Redact all</button>
                  <button type="button" class="reset-btn" onclick={() => onSetAllNotePiiActions(activeSelection, "allow")}>Allow all</button>
                  <button type="button" class="reset-btn" onclick={() => onSetAllNotePiiActions(activeSelection, "block")}>Block all</button>
                  {#if selectedNoteEntry?.rules.length}
                    <button type="button" class="reset-btn" onclick={() => onResetNoteDefaultsForPath(activeSelection)}>Reset note</button>
                  {/if}
                </div>
                {#if selectedNoteEntry?.unredactedOrigins.length}
                  <div class="disclosure-warning">
                    Already sent unredacted to {selectedNoteEntry.unredactedOrigins.join(", ")} in this session.
                  </div>
                {/if}
                <div class="rule-list">
                  {#each summary.availableRules || [] as rule (rule.id)}
                    {@const currentAction = selectedRuleMap.get(rule.id) || ""}
                    <div class="rule-row" data-rule-id={rule.id} class:overridden={!!currentAction} class:blinking={blinkingRuleId === rule.id}>
                      <div class="rule-info">
                        <strong class="rule-name">{rule.name}</strong>
                        <span class="rule-sep muted">-</span>
                        <em class="rule-id muted">{rule.id}</em>
                      </div>
                      <div class="rule-controls">
                        <select
                          class="action-select {actionClass(currentAction)}"
                          aria-label="Session privacy action for {rule.id} on {activeSelection}"
                          value={currentAction}
                          onchange={e => onSetNotePiiAction(activeSelection, rule.id, e.currentTarget.value)}
                        >
                          <option value="">Ask (default)</option>
                          <option value="redact">Redact</option>
                          <option value="allow">Allow</option>
                          <option value="block">Block</option>
                        </select>
                      </div>
                    </div>
                  {/each}
                  {#each extraSelectedRules as rule (rule.ruleId)}
                    <div class="rule-row overridden" data-rule-id={rule.ruleId} class:blinking={blinkingRuleId === rule.ruleId}>
                      <div class="rule-info">
                        <strong class="rule-name">{rule.ruleName}</strong>
                        <span class="pill {actionClass(rule.action)}">{actionLabel(rule.action)}</span>
                        <span class="rule-sep muted">-</span>
                        <em class="rule-id muted">{rule.ruleId}</em>
                      </div>
                      <div class="rule-controls">
                        <button
                          type="button"
                          class="reset-btn"
                          onclick={() => onResetNotePiiAction(rule.ruleId, activeSelection)}
                        >
                          Reset
                        </button>
                      </div>
                    </div>
                  {/each}
                </div>
              {/if}
            {:else}
              <div class="empty-state muted">
                No notes found in this vault yet. Open or create a note to configure per-note session defaults.
              </div>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </section>
{/if}

<style>
  .note-defaults-collapsed {
    flex: none;
    border-bottom: 1px solid var(--background-modifier-border);
    background: var(--background-secondary);
  }
  .note-defaults-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    height: auto;
    padding: 6px 8px;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: 0;
    box-shadow: none;
    color: var(--text-normal);
    font-size: var(--font-ui-small);
    cursor: pointer;
  }
  .note-defaults-toggle:hover {
    background: var(--background-modifier-hover);
  }
  .note-defaults-toggle.expanded {
    flex: 1;
    min-width: 0;
  }
  .chevron {
    flex: none;
    color: var(--text-muted);
    font-size: 11px;
  }
  .toggle-title {
    font-weight: var(--font-semibold);
    white-space: nowrap;
  }
  .summary-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-left: auto;
    justify-content: flex-end;
  }

  .note-defaults-scrim {
    position: absolute;
    inset: 0;
    z-index: 14;
    background: rgba(0, 0, 0, 0.25);
  }
  .note-defaults-drawer {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 85%;
    max-height: 85%;
    z-index: 15;
    display: flex;
    flex-direction: column;
    background: var(--background-primary);
    border-bottom: 1px solid var(--background-modifier-border);
    border-radius: 0 0 10px 10px;
    box-shadow: var(--shadow-l, 0 8px 24px rgba(0, 0, 0, 0.24));
    overflow: hidden;
  }
  .drawer-header {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding-right: 8px;
    background: var(--background-secondary);
    border-bottom: 1px solid var(--background-modifier-border);
  }
  .collapse-btn {
    flex: none;
    height: auto;
    padding: 3px 8px;
    font-size: var(--font-ui-smaller);
  }
  .drawer-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .drawer-body > :global(*) {
    flex-shrink: 0;
  }

  .overview-card {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--background-modifier-border);
    border-radius: 8px;
    background: var(--background-secondary);
  }
  .overview-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 16px;
    align-items: center;
  }
  .overview-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--font-ui-small);
  }
  .overview-label {
    color: var(--text-muted);
  }
  .overview-controls {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .overview-card p {
    margin: 0;
  }

  .saved-notes-card {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--background-modifier-border);
    border-radius: 8px;
    background: var(--background-secondary);
  }
  .empty-saved {
    margin: 0;
    line-height: 1.4;
  }
  .section-heading {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    padding-top: 2px;
    font-size: var(--font-ui-small);
  }
  .configure-card {
    flex: none;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--background-modifier-border);
    border-radius: 8px;
    background: var(--background-secondary);
  }
  .configure-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    height: auto;
    padding: 7px 10px;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: 0;
    box-shadow: none;
    color: var(--text-normal);
    font-size: var(--font-ui-small);
    cursor: pointer;
  }
  .configure-toggle:hover {
    background: var(--background-modifier-hover);
  }
  .configure-meta {
    margin-left: auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .configure-body {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 10px 10px;
    border-top: 1px solid var(--background-modifier-border);
    background: var(--background-primary);
  }
  .note-combobox {
    position: relative;
  }
  .note-picker-row {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .note-search {
    flex: 1;
    min-width: 0;
    height: auto;
    padding: 4px 8px;
    font-size: var(--font-ui-small);
  }
  .note-dropdown-btn {
    flex: none;
    height: auto;
    padding: 4px 8px;
    font-size: var(--font-ui-smaller);
  }
  .note-menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    z-index: 20;
    max-height: 200px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px;
    background: var(--background-primary);
    border: 1px solid var(--background-modifier-border);
    border-radius: 8px;
    box-shadow: var(--shadow-s);
  }
  .note-option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    height: auto;
    padding: 4px 8px;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: 5px;
    box-shadow: none;
    color: var(--text-normal);
    font-size: var(--font-ui-small);
    cursor: pointer;
  }
  .note-option:hover, .note-option.highlighted {
    background: var(--background-modifier-hover);
  }
  .note-option.current {
    font-weight: var(--font-semibold);
  }
  .note-option-path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .note-option-badges {
    display: inline-flex;
    gap: 4px;
    flex: none;
  }
  .note-empty {
    padding: 6px 8px;
  }
  .bulk-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .note-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .note-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 10px;
    border: 1px solid var(--background-modifier-border);
    border-radius: 8px;
    background: var(--background-primary);
  }
  .note-card.selected {
    border-left: 3px solid var(--interactive-accent);
  }
  .note-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .note-link {
    background: transparent;
    border: none;
    box-shadow: none;
    padding: 0;
    height: auto;
    text-align: left;
    color: var(--text-accent);
    cursor: pointer;
  }
  .note-path {
    font-size: var(--font-ui-small);
    font-weight: var(--font-semibold);
    overflow-wrap: anywhere;
  }
  .saved-rule-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .disclosure-warning {
    color: var(--text-warning, var(--text-error));
    font-size: var(--font-ui-smaller);
  }
  .rule-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-top: 4px;
    border-top: 1px solid var(--background-modifier-border);
  }
  .rule-row {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 8px;
    border: 1px solid var(--background-modifier-border);
    border-radius: 6px;
    background: var(--background-primary);
  }
  .rule-row.overridden {
    border-left: 3px solid var(--interactive-accent);
  }
  .rule-info {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px;
  }
  .rule-name {
    font-size: var(--font-ui-small);
  }
  .rule-sep {
    opacity: 0.7;
  }
  .rule-id {
    font-style: italic;
    font-size: var(--font-ui-smaller);
    overflow-wrap: anywhere;
  }
  .rule-controls {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .rule-controls select {
    height: auto;
    padding: 2px 22px 2px 6px;
    font-size: var(--font-ui-smaller);
  }
  .action-select.allow {
    color: var(--color-green, #4caf50);
    border-color: currentColor;
  }
  .action-select.override {
    color: var(--text-accent);
    border-color: currentColor;
  }
  .action-select.deny {
    color: var(--text-error);
    border-color: currentColor;
  }
  .reset-all-btn, .reset-btn {
    height: auto;
    padding: 3px 8px;
    font-size: var(--font-ui-smaller);
  }
  .empty-state {
    padding: 12px 10px;
    border: 1px dashed var(--background-modifier-border);
    border-radius: 8px;
    line-height: 1.4;
  }
  .muted {
    color: var(--text-muted);
    font-size: var(--font-ui-smaller);
  }

  .pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: var(--font-ui-smaller);
    line-height: 1.3;
    border: 1px solid var(--background-modifier-border);
    color: var(--text-muted);
    background: var(--background-primary);
    white-space: nowrap;
  }
  .pill.allow {
    color: var(--color-green, #4caf50);
    border-color: currentColor;
  }
  .pill.ask {
    color: var(--text-muted);
  }
  .pill.deny {
    color: var(--text-error);
    border-color: currentColor;
  }
  .pill.override {
    color: var(--text-accent);
    border-color: currentColor;
  }
  .pill-btn {
    height: auto;
    box-shadow: none;
    cursor: pointer;
  }
  .pill-btn:hover, .pill-btn:focus-visible {
    background: var(--background-modifier-hover);
  }
  .rule-row.blinking,
  .rule-row.blinking select,
  .rule-row.blinking .reset-btn {
    animation: outline-blink 0.5s ease-in-out 3;
  }
  @keyframes outline-blink {
    0%, 100% {
      outline: 2px solid transparent;
      outline-offset: 1px;
    }
    50% {
      outline: 2px solid var(--interactive-accent);
      outline-offset: 1px;
    }
  }
</style>
