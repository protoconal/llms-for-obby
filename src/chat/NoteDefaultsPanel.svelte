<script>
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

    {#if summary.notes.length}
      <div class="pinned-notes">
        <div class="section-heading">
          <strong>Notes with saved defaults</strong>
          <span class="muted">{summary.notes.length} note{summary.notes.length === 1 ? "" : "s"}</span>
        </div>
        <div class="note-list">
          {#each summary.notes as note (note.path)}
            <div class="note-card" class:selected={note.path === activeSelection}>
              <div class="note-card-header">
                <button
                  type="button"
                  class="note-link"
                  onclick={() => { selectedNote = note.path; }}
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
                  <span class="pill {actionClass(rule.action)}">{rule.ruleName}: {actionLabel(rule.action)}</span>
                {/each}
              </div>
            </div>
          {/each}
        </div>
      </div>
    {/if}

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

      <div class="section-heading">
        <strong>Configure note defaults</strong>
        {#if activeSelection}<span class="muted">{selectedNoteEntry?.rules.length || 0} saved</span>{/if}
      </div>

      {#if summary.availableNotes?.length}
        <div class="note-picker-card">
          <div class="note-picker-row">
            <select
              class="note-select"
              aria-label="Select note for session privacy defaults"
              value={activeSelection}
              onchange={e => { selectedNote = e.currentTarget.value; }}
            >
              {#each summary.availableNotes as path (path)}
                {@const savedCount = summary.notes.find(n => n.path === path)?.rules.length || 0}
                <option value={path}>
                  {path}{path === summary.activeNotePath ? " (active note)" : ""}{savedCount ? ` · ${savedCount} saved` : ""}
                </option>
              {/each}
            </select>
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
                <div class="rule-row" class:overridden={!!currentAction}>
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
                <div class="rule-row overridden">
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
        </div>
      {:else}
        <div class="empty-state muted">
          No notes found in this vault yet. Open or create a note to configure per-note session defaults.
        </div>
      {/if}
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
  .pinned-notes {
    flex: none;
    max-height: 30%;
    overflow-y: auto;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: var(--background-secondary);
    border-bottom: 1px solid var(--background-modifier-border);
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

  .overview-card {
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

  .section-heading {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    padding-top: 2px;
    font-size: var(--font-ui-small);
  }
  .note-picker-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--background-modifier-border);
    border-radius: 8px;
    background: var(--background-primary);
  }
  .note-picker-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .note-select {
    width: 100%;
    height: auto;
    padding: 4px 24px 4px 8px;
    font-size: var(--font-ui-small);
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
</style>
