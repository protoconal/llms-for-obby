<script>
  import Drawer from "./Drawer.svelte";
  import NotePicker from "./NotePicker.svelte";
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
</script>

<Drawer title="Privacy scanner decisions" bind:open {onToggle} bodyGap="8px">
  {#snippet pills()}
    {#if summary?.noteCount}
      <span class="pill" title="{summary.noteCount} notes"><span class="pill-icon" aria-hidden="true">▤ </span>{summary.noteCount}<span class="pill-label">{" "}note{summary.noteCount === 1 ? "" : "s"}</span></span>
      {#if summary.counts.allow}<span class="pill allow" title="Allow {summary.counts.allow}"><span class="pill-label">Allow{" "}</span><span class="pill-icon" aria-hidden="true">✓ </span>{summary.counts.allow}</span>{/if}
      {#if summary.counts.redact}<span class="pill override" title="Redact {summary.counts.redact}"><span class="pill-label">Redact{" "}</span><span class="pill-icon" aria-hidden="true">▧ </span>{summary.counts.redact}</span>{/if}
      {#if summary.counts.block}<span class="pill deny" title="Block {summary.counts.block}"><span class="pill-label">Block{" "}</span><span class="pill-icon" aria-hidden="true">× </span>{summary.counts.block}</span>{/if}
    {:else}
      <span class="pill" title="None"><span class="pill-label">None</span><span class="pill-icon" aria-hidden="true">0</span></span>
    {/if}
  {/snippet}
  {#snippet openPills()}
    {#if summary?.noteCount}<span class="pill" title="{summary.noteCount} notes"><span class="pill-icon" aria-hidden="true">▤ </span>{summary.noteCount}<span class="pill-label">{" "}note{summary.noteCount === 1 ? "" : "s"}</span></span>{/if}
  {/snippet}
  {#snippet children()}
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
        <p class="muted">
          Per-note privacy defaults are remembered across restarts for this chat session. Allow defaults automatically reset if the note is modified.
        </p>
      </div>

      <div class="saved-notes-card">
        <div class="section-heading">
          <strong>Configured decisions</strong>
          <div class="section-heading-controls">
            <span class="muted">{summary.notes.length} note{summary.notes.length === 1 ? "" : "s"}</span>
            {#if summary.ruleCount > 0}
              <button type="button" class="reset-all-btn" onclick={onResetAllNotePiiActions}>
                Reset all note defaults ({summary.ruleCount})
              </button>
            {/if}
          </div>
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
              <NotePicker notes={summary.availableNotes} savedNotes={summary.notes} activeNotePath={summary.activeNotePath}
                selected={activeSelection} listId="{panelId}-notes" onselect={path => { selectedNote = path; }} />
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
  {/snippet}
</Drawer>

<style>
  .chevron {
    flex: none;
    color: var(--text-muted);
    font-size: 11px;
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
  .overview-card p {
    margin: 0;
  }

  .saved-notes-card {
    flex: none;
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    max-height: 80vh;
    overflow-y: auto;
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
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 2px;
    font-size: var(--font-ui-small);
  }
  .section-heading-controls {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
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
    color: var(--llms-text-accent);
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
    color: var(--llms-text-warning);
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
    color: var(--llms-text-success);
    border-color: currentColor;
  }
  .action-select.override {
    color: var(--llms-text-accent);
    border-color: currentColor;
  }
  .action-select.deny {
    color: var(--llms-text-error);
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
  .muted, .configure-card :global(.muted) {
    color: var(--text-muted);
    font-size: var(--font-ui-smaller);
  }

  .pill, .configure-card :global(.pill) {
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
  .pill.allow, .configure-card :global(.pill.allow) {
    color: var(--llms-text-success);
    border-color: currentColor;
  }
  .pill.ask, .configure-card :global(.pill.ask) {
    color: var(--text-muted);
  }
  .pill.deny, .configure-card :global(.pill.deny) {
    color: var(--llms-text-error);
    border-color: currentColor;
  }
  .pill.override, .configure-card :global(.pill.override) {
    color: var(--llms-text-accent);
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
