<script>
  import Drawer from "./Drawer.svelte";
  let {
    summary,
    open = $bindable(false),
    onToggle = null,
    onSetSessionPolicy,
    onResetAllSessionPolicies,
    onToggleAskBypass
  } = $props();

  function policyLabel(policy) {
    if (policy === "allow") return "Allow";
    if (policy === "deny") return "Deny";
    return "Ask";
  }

  function effectiveLabel(tool) {
    if (tool.bypassed) return "Allow (bypassed)";
    return policyLabel(tool.effectivePolicy);
  }

  const counts = $derived.by(() => {
    const result = { allow: 0, ask: 0, deny: 0 };
    for (const tool of summary?.builtinTools || []) {
      result[tool.effectiveAction] = (result[tool.effectiveAction] || 0) + 1;
    }
    return result;
  });
</script>

<Drawer title="Default tool actions" bind:open {onToggle} bodyGap="10px">
  {#snippet pills()}
    {#if counts.allow}<span class="pill allow" title="Allow {counts.allow}"><span class="pill-label">Allow{" "}</span><span class="pill-icon" aria-hidden="true">✓ </span>{counts.allow}</span>{/if}
    {#if counts.ask}<span class="pill ask" title="Ask {counts.ask}"><span class="pill-label">Ask{" "}</span><span class="pill-icon" aria-hidden="true">? </span>{counts.ask}</span>{/if}
    {#if counts.deny}<span class="pill deny" title="Deny {counts.deny}"><span class="pill-label">Deny{" "}</span><span class="pill-icon" aria-hidden="true">× </span>{counts.deny}</span>{/if}
    {#if summary?.bypassAskPolicies}<span class="pill warn" title="Ask bypassed"><span class="pill-label">Ask bypassed</span><span class="pill-icon" aria-hidden="true">!</span></span>{/if}
    {#if summary?.overrideCount}<span class="pill override" title="{summary.overrideCount} session overrides"><span class="pill-icon" aria-hidden="true">⚙ </span>{summary.overrideCount}<span class="pill-label">{" "}override{summary.overrideCount === 1 ? "" : "s"}</span></span>{/if}
  {/snippet}
  {#snippet openPills()}
    {#if counts.allow}<span class="pill allow" title="Allow {counts.allow}"><span class="pill-label">Allow{" "}</span><span class="pill-icon" aria-hidden="true">✓ </span>{counts.allow}</span>{/if}
    {#if counts.ask}<span class="pill ask" title="Ask {counts.ask}"><span class="pill-label">Ask{" "}</span><span class="pill-icon" aria-hidden="true">? </span>{counts.ask}</span>{/if}
    {#if counts.deny}<span class="pill deny" title="Deny {counts.deny}"><span class="pill-label">Deny{" "}</span><span class="pill-icon" aria-hidden="true">× </span>{counts.deny}</span>{/if}
  {/snippet}
  {#snippet children()}
<div class="overview-card">
        <div class="overview-row">
          <div class="overview-item">
            <span class="overview-label">Fallback default</span>
            <span class="pill {summary.defaultToolPolicy}">{policyLabel(summary.defaultToolPolicy)}</span>
          </div>
          <div class="overview-item">
            <span class="overview-label">Privacy scan</span>
            <span class="pill {summary.piiScanEnabled ? 'allow' : 'ask'}">{summary.piiScanEnabled ? "On" : "Off"}</span>
          </div>
          <button
            type="button"
            class="guard-toggle"
            class:bypassed={summary.bypassAskPolicies}
            aria-pressed={summary.bypassAskPolicies}
            title="Automatically approve Ask decisions for this chat (Deny and personal-information checks still apply)"
            onclick={onToggleAskBypass}
          >
            {summary.bypassAskPolicies ? "Ask policies bypassed" : "Ignore Ask policies"}
          </button>
        </div>
        <div class="overview-controls">
          {#if summary.overrideCount > 0}
            <button type="button" class="reset-all-btn" onclick={onResetAllSessionPolicies}>
              Reset session overrides ({summary.overrideCount})
            </button>
          {/if}
        </div>
        <p class="muted">
          Global tool policies are configured in Settings → Policy. Session overrides below apply only to this chat and do not affect MCP, subplugin, or personal-information checks.
        </p>
      </div>

      <div class="section-heading">
        <strong>Built-in tools</strong>
        <span class="muted">{summary.builtinTools.length} tools</span>
      </div>
      <div class="tool-list">
        {#each summary.builtinTools as tool (tool.name)}
          <div class="tool-row" class:overridden={tool.sessionPolicy !== null}>
            <div class="tool-info">
              <div class="tool-title-line">
                <code class="tool-name">{tool.name}</code>
                <span class="pill {tool.effectiveAction}" class:bypassed={tool.bypassed}>
                  {effectiveLabel(tool)}
                </span>
              </div>
              {#if tool.description}
                <div class="tool-desc muted">{tool.description}</div>
              {/if}
              <div class="tool-meta muted">
                Global: {policyLabel(tool.globalPolicy)}
                {#if tool.sessionPolicy} · Session override{/if}
              </div>
            </div>
            <div class="tool-control">
              <select
                aria-label="Session action for {tool.name}"
                value={tool.sessionPolicy || ""}
                onchange={e => onSetSessionPolicy(tool.name, e.currentTarget.value)}
              >
                <option value="">Default ({policyLabel(tool.globalPolicy)})</option>
                <option value="ask">Ask (this chat)</option>
                <option value="allow">Allow (this chat)</option>
                <option value="deny">Deny (this chat)</option>
              </select>
            </div>
          </div>
        {/each}
      </div>

      <div class="section-heading">
        <strong>External tools</strong>
        <span class="muted">MCP &amp; Obsidian subplugins</span>
      </div>
      {#if summary.externalTools.length}
        <div class="tool-list">
          {#each summary.externalTools as tool (tool.id)}
            <div class="tool-row">
              <div class="tool-info">
                <div class="tool-title-line">
                  <code class="tool-name">{tool.provider}: {tool.name}</code>
                  <span class="pill {tool.policy}">{policyLabel(tool.policy)}</span>
                  <span class="pill source">{tool.source === "mcp" ? "MCP" : "Subplugin"}</span>
                  {#if tool.status !== "connected"}
                    <span class="pill ask">{tool.status}</span>
                  {/if}
                </div>
                {#if tool.description}
                  <div class="tool-desc muted">{tool.description}</div>
                {/if}
                <div class="tool-meta muted">Configured in Settings · Not affected by Ask-policy bypass</div>
              </div>
            </div>
          {/each}
        </div>
      {:else}
        <p class="muted empty-external">No enabled MCP or Obsidian subplugin tools.</p>
      {/if}
  {/snippet}
</Drawer>

<style>
  .tool-actions-collapsed {
    flex: none;
    border-bottom: 1px solid var(--background-modifier-border);
    background: var(--background-secondary);
  }
  .tool-actions-toggle {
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
  .tool-actions-toggle:hover {
    background: var(--background-modifier-hover);
  }
  .tool-actions-toggle.expanded {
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

  .tool-actions-scrim {
    position: absolute;
    inset: 0;
    z-index: 14;
    background: rgba(0, 0, 0, 0.25);
  }
  .tool-actions-drawer {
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
  .drawer-body > :global(*) {
    flex-shrink: 0;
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

  .guard-toggle, .reset-all-btn, .reset-btn {
    height: auto;
    padding: 3px 8px;
    font-size: var(--font-ui-smaller);
  }
  .guard-toggle { margin-left: auto; }
  .guard-toggle.bypassed {
    color: var(--text-error);
    background: color-mix(in srgb, var(--text-error) 14%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--text-error) 45%, transparent);
  }

  .section-heading {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    padding-top: 2px;
    font-size: var(--font-ui-small);
  }
  .tool-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tool-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--background-modifier-border);
    border-radius: 8px;
    background: var(--background-primary);
  }
  .tool-row.overridden {
    border-left: 3px solid var(--interactive-accent);
  }
  .tool-info {
    flex: 1 1 180px;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .tool-title-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .tool-name {
    font-size: var(--font-ui-small);
    overflow-wrap: anywhere;
  }
  .tool-desc {
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .tool-meta {
    font-size: var(--font-ui-smaller);
  }
  .tool-control {
    flex: none;
  }
  .tool-control select {
    height: auto;
    padding: 3px 24px 3px 8px;
    font-size: var(--font-ui-smaller);
  }
  .empty-external {
    margin: 0;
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
  .pill.deny, .pill.warn {
    color: var(--text-error);
    border-color: currentColor;
  }
  .pill.override {
    color: var(--text-accent);
    border-color: currentColor;
  }
  .pill.source {
    color: var(--text-muted);
  }
</style>
