<script>
  let {
    summary,
    open = $bindable(false),
    onToggle = null,
    onSetNotePiiAction,
    onResetNotePiiAction,
    onResetNoteDefaultsForPath,
    onResetAllNotePiiActions
  } = $props();

  const panelId = $props.id();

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
      <span class="toggle-title">Session default actions (per note)</span>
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
    aria-label="Session default actions per note"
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
        <span class="toggle-title">Session default actions (per note)</span>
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
            <span class="overview-label">Active defaults</span>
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
          Per-note privacy actions apply only to this chat session. Allow defaults automatically reset if the note is modified.
        </p>
      </div>

      {#if summary.notes.length}
        <div class="note-list">
          {#each summary.notes as note (note.path)}
            <div class="note-card">
              <div class="note-card-header">
                <code class="note-path">{note.path}</code>
                <button
                  type="button"
                  class="reset-btn"
                  onclick={() => onResetNoteDefaultsForPath(note.path)}
                >
                  Reset note
                </button>
              </div>
              {#if note.unredactedOrigins.length}
                <div class="disclosure-warning">
                  Already sent unredacted to {note.unredactedOrigins.join(", ")} in this session.
                </div>
              {/if}
              <div class="rule-list">
                {#each note.rules as rule (rule.ruleId)}
                  <div class="rule-row">
                    <div class="rule-info">
                      <div class="rule-title-line">
                        <strong class="rule-name">{rule.ruleName}</strong>
                        <span class="pill {actionClass(rule.action)}">{actionLabel(rule.action)}</span>
                      </div>
                      <code class="rule-id muted">{rule.ruleId}</code>
                    </div>
                    <div class="rule-controls">
                      <select
                        aria-label="Session privacy action for {rule.ruleId} on {note.path}"
                        value={rule.action}
                        onchange={e => onSetNotePiiAction(note.path, rule.ruleId, e.currentTarget.value)}
                      >
                        <option value="ask">Ask (reset)</option>
                        <option value="redact">Redact</option>
                        <option value="allow">Allow</option>
                        <option value="block">Block</option>
                      </select>
                      <button
                        type="button"
                        class="reset-btn"
                        onclick={() => onResetNotePiiAction(rule.ruleId, note.path)}
                      >
                        Reset
                      </button>
                    </div>
                  </div>
                {/each}
              </div>
            </div>
          {/each}
        </div>
      {:else}
        <div class="empty-state muted">
          No per-note session default actions yet. When a privacy check prompts for a note, check “Set as default action” to save it here for this chat session.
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
  .drawer-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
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

  .note-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .note-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 10px;
    border: 1px solid var(--background-modifier-border);
    border-left: 3px solid var(--interactive-accent);
    border-radius: 8px;
    background: var(--background-primary);
  }
  .note-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .note-path {
    font-size: var(--font-ui-small);
    font-weight: var(--font-semibold);
    overflow-wrap: anywhere;
  }
  .disclosure-warning {
    color: var(--text-warning, var(--text-error));
    font-size: var(--font-ui-smaller);
  }
  .rule-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 4px;
    border-top: 1px solid var(--background-modifier-border);
  }
  .rule-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .rule-info {
    flex: 1 1 160px;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .rule-title-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .rule-name {
    font-size: var(--font-ui-small);
  }
  .rule-id {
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
    padding: 3px 24px 3px 8px;
    font-size: var(--font-ui-smaller);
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
