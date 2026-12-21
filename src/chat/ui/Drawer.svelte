<script>
  let {
    title,
    open = $bindable(false),
    onToggle = null,
    bodyGap = "10px",
    pills,
    openPills,
    beforeBody,
    children
  } = $props();

  const panelId = $props.id();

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

<div class="drawer-root" style="display: contents">
  {#if !open}
    <div class="drawer-collapsed">
      <button
        type="button"
        class="drawer-toggle"
        aria-expanded="false"
        aria-controls={panelId}
        onclick={toggle}
      >
        <span class="chevron" aria-hidden="true">▸</span>
        <span class="toggle-title">{title}</span>
        <span class="summary-pills">
          {@render pills?.()}
        </span>
      </button>
    </div>
  {:else}
    <div class="drawer-scrim" aria-hidden="true" onclick={close}></div>
    <section id={panelId} class="drawer" aria-label={title}>
      <div class="drawer-header">
        <button
          type="button"
          class="drawer-toggle expanded"
          aria-expanded="true"
          aria-controls={panelId}
          onclick={close}
        >
          <span class="chevron" aria-hidden="true">▾</span>
          <span class="toggle-title">{title}</span>
          <span class="summary-pills">
            {@render openPills?.()}
          </span>
        </button>
        <button type="button" class="collapse-btn" onclick={close}>Collapse</button>
      </div>
      {@render beforeBody?.()}
      <div class="drawer-body" style:gap={bodyGap}>
        {@render children()}
      </div>
    </section>
  {/if}
</div>

<style>
  .drawer-collapsed {
    container: drawer-header / inline-size;
    flex: none;
    border-bottom: 1px solid var(--background-modifier-border);
    background: var(--background-secondary);
  }
  .drawer-toggle {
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
  .drawer-toggle:hover {
    background: var(--background-modifier-hover);
  }
  .drawer-toggle.expanded {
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
  }
  .summary-pills {
    display: flex;
    flex: 1;
    flex-wrap: wrap;
    gap: 4px;
    justify-content: flex-end;
  }
  .summary-pills :global(.pill) {
    gap: 3px;
  }
  .drawer-scrim {
    position: absolute;
    inset: 0;
    z-index: 14;
    background: rgba(0, 0, 0, 0.25);
  }
  .drawer {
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
    box-shadow: var(--shadow-l, 0 8px 24px rgba(0, 0, 0, 0.24));
    overflow: hidden;
  }
  .drawer-header {
    container: drawer-header / inline-size;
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
  }
  .drawer-body > :global(*) {
    flex-shrink: 0;
  }
  .drawer-root :global(.pill) {
    display: inline-flex;
    align-items: center;
    width: fit-content;
    border: 1px solid var(--background-modifier-border);
    border-radius: 999px;
    padding: 1px 6px;
    background: var(--background-secondary);
    color: var(--text-muted);
    font-size: var(--font-ui-smaller);
  }
  .drawer-root :global(.pill-icon) {
    display: none;
  }
  @container drawer-header (max-width: 480px) {
    .drawer-root :global(.pill-label) {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }
    .drawer-root :global(.pill-icon) {
      display: inline;
    }
  }
  .drawer-root :global(.pill.allow) {
    color: var(--llms-text-success);
  }
  .drawer-root :global(.pill.ask),
  .drawer-root :global(.pill.override) {
    color: var(--llms-text-warning);
  }
  .drawer-root :global(.pill.deny),
  .drawer-root :global(.pill.warn) {
    color: var(--llms-text-error);
  }
  .drawer-root :global(.muted) {
    color: var(--text-muted);
  }
  .drawer-root :global(.section-heading) {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
  }
  .drawer-root :global(.overview-card) {
    border: 1px solid var(--background-modifier-border);
  }
</style>
