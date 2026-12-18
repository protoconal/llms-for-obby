<script>
  let { manager, openChat } = $props();
  let state = $state(snapshot());
  let working = $state(false);
  let error = $state("");
  let editingId = $state("");
  let deletingId = $state("");
  let name = $state("");

  function snapshot() {
    return {
      items: manager.items.map(item => ({ ...item })),
      currentId: manager.currentId,
      loading: manager.loading,
      error: manager.error,
      sessions: Array.from(manager.sessions, ([id, session]) => ({
        id, busy: session.busy || session.processing, loading: session.loading,
        queued: session.queue.length, waiting: session.queue.filter(job => job.status !== "running").length,
        storageError: session.storageError, hasMessages: session.messages.length > 0
      }))
    };
  }
  $effect(() => manager.subscribe(() => { state = snapshot(); }));

  function status(session) {
    if (session?.storageError) return "Storage error";
    if (session?.loading) return "Loading";
    if (session?.busy) return session.waiting ? `Working · ${session.waiting} queued` : "Working";
    if (session?.queued) return `${session.queued} queued`;
    return "Ready";
  }
  function canDelete(session) {
    return state.items.length > 1 && session && !session.busy && !session.loading && !session.queued && !session.storageError;
  }
  function canExport(session) {
    return session?.hasMessages && !session.busy && !session.loading && !session.queued && !session.storageError;
  }
  async function act(operation) {
    if (working) return;
    working = true;
    error = "";
    try { await operation(); editingId = ""; deletingId = ""; }
    catch (failure) { error = failure.message; }
    finally { working = false; }
  }
  function startRename(item) {
    name = item.name;
    editingId = item.id;
    deletingId = "";
    error = "";
  }
</script>

<div class="sessions-pane">
  <header class="pane-header">
    <div>
      <div class="eyebrow">YOUR WORKSPACE</div>
      <h2>Chat sessions</h2>
      <p>Pick up a conversation or start something new.</p>
    </div>
    <button class="new-chat" disabled={working || state.loading || !!state.error} onclick={() => act(() => manager.create())}>+ New chat</button>
  </header>

  {#if state.loading}
    <p class="muted">Loading chat sessions...</p>
  {:else if state.error}
    <div class="error" role="alert">Chat sessions could not be loaded: {state.error}
      <button onclick={() => manager.retry()}>Retry</button>
    </div>
  {:else}
    <div class="list-heading"><span>CONVERSATIONS</span><span>{state.items.length}</span></div>
    {#if error}<div class="error" role="alert">{error}</div>{/if}
    <div class="session-list" aria-label="Chat sessions">
      {#each state.items as item (item.id)}
        {@const session = state.sessions.find(entry => entry.id === item.id)}
        <section class="session-card" class:current={item.id === state.currentId} aria-label={item.name}>
          <button class="session-select" disabled={working} aria-current={item.id === state.currentId ? "true" : undefined}
            onclick={() => act(async () => { await manager.switchTo(item.id); await openChat(); })}>
            <span class="session-icon" aria-hidden="true">✦</span>
            <span class="session-details">
              <strong>{item.name}</strong>
              <span class="session-status" class:problem={!!session?.storageError}>
                <span class="status-dot" class:busy={!!session?.busy}></span>{status(session)}
                {#if item.id === state.currentId}<span class="current-label">Current</span>{/if}
              </span>
            </span>
            <span class="open-label">Open →</span>
          </button>
          {#if editingId === item.id}
            <form class="session-form" onsubmit={event => { event.preventDefault(); act(() => manager.rename(item.id, name)); }}>
              <label for="session-name-{item.id}">Chat name</label>
              <input id="session-name-{item.id}" maxlength="100" bind:value={name} />
              <div class="form-actions">
                <button disabled={working || !name.trim()}>Save name</button>
                <button type="button" disabled={working} onclick={() => editingId = ""}>Cancel</button>
              </div>
            </form>
          {:else if deletingId === item.id}
            <div class="session-form" role="group" aria-label="Confirm chat deletion">
              <span>Delete this chat and its draft and queue snapshots? Saved archives remain.</span>
              <div class="form-actions">
                <button class="danger" disabled={working || !canDelete(session)} onclick={() => act(() => manager.remove(item.id))}>Confirm delete</button>
                <button disabled={working} onclick={() => deletingId = ""}>Cancel</button>
              </div>
            </div>
          {:else}
            <div class="card-actions">
              <button disabled={working || !canExport(session)} aria-label="Export {item.name} to Markdown"
                onclick={() => manager.getSession(item.id).exportMarkdown()}>Export</button>
              <button disabled={working} aria-label="Rename {item.name}" onclick={() => startRename(item)}>Rename</button>
              <button class="danger" disabled={working || !canDelete(session)}
                title={!canDelete(session) ? "Keep at least one chat; chats with active, queued, or unsaved work cannot be deleted." : "Delete chat"}
                aria-label="Delete {item.name}" onclick={() => { deletingId = item.id; editingId = ""; error = ""; }}>Delete</button>
            </div>
          {/if}
        </section>
      {/each}
    </div>
    <p class="footnote">Chats have independent conversations and queues. Running requests continue when you switch.</p>
  {/if}
</div>

<style>
  .sessions-pane { height: 100%; overflow-y: auto; padding: 8px 2px 20px; }
  .pane-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 4px 2px 20px; }
  .eyebrow, .list-heading { color: var(--text-muted); font-size: var(--font-ui-smaller); font-weight: var(--font-semibold); letter-spacing: .08em; }
  h2 { margin: 4px 0; font-size: var(--font-ui-large); }
  .pane-header p, .footnote { margin: 0; color: var(--text-muted); font-size: var(--font-ui-small); }
  .new-chat { height: auto; padding: 7px 10px; background: var(--interactive-accent); color: var(--text-on-accent); }
  .list-heading { display: flex; justify-content: space-between; padding: 0 3px 8px; }
  .session-list { display: flex; flex-direction: column; gap: 8px; }
  .session-card { min-width: 0; border: 1px solid var(--background-modifier-border); border-radius: 10px; background: var(--background-secondary); }
  .session-card.current { border-color: var(--interactive-accent); }
  .session-select { display: flex; align-items: center; gap: 10px; width: 100%; height: auto; min-width: 0; padding: 12px;
    text-align: left; color: var(--text-normal); background: transparent; box-shadow: none; border: 0; }
  .session-select:hover { background: var(--background-modifier-hover); }
  .session-icon { display: grid; place-items: center; flex: none; width: 34px; height: 34px; border-radius: 10px;
    color: var(--text-accent); background: var(--background-primary); font-size: 18px; }
  .session-details { display: flex; flex: 1; flex-direction: column; gap: 4px; min-width: 0; }
  .session-details strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .session-status { display: flex; align-items: center; gap: 5px; color: var(--text-muted); font-size: var(--font-ui-smaller); }
  .session-status.problem { color: var(--text-error); }
  .status-dot { width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--text-muted); }
  .status-dot.busy { background: var(--color-orange, #ff9800); }
  .current-label { color: var(--text-accent); }
  .open-label { flex: none; color: var(--text-muted); font-size: var(--font-ui-smaller); }
  .card-actions, .form-actions { display: flex; gap: 6px; }
  .card-actions { padding: 0 12px 10px 56px; }
  .card-actions button, .form-actions button { height: auto; padding: 3px 8px; font-size: var(--font-ui-smaller); }
  .danger { color: var(--text-error); }
  .session-form { display: flex; flex-direction: column; gap: 7px; padding: 0 12px 12px; font-size: var(--font-ui-small); }
  .session-form input { width: 100%; }
  .error { margin-bottom: 10px; color: var(--text-error); }
  .muted, .footnote { color: var(--text-muted); }
  .footnote { margin: 16px 3px 0; line-height: 1.5; }
</style>
