<script>
  import { untrack } from "svelte";
  import { Notice } from "obsidian";
  import ChatPanel from "./ChatPanel.svelte";
  import { promptFullContext } from "./FullContextModal";
  import { exportFullContext, importFullContext } from "../session/full-context-service";

  let { manager, app, owner } = $props();
  let state = $state(snapshot());
  let drafts = $state(untrack(() => Object.fromEntries(manager.items.map(item => [item.id, ""]))));
  let attachments = $state(untrack(() => Object.fromEntries(manager.items.map(item => [item.id, []]))));
  let launchError = $state("");
  let loadedId = "";
  let current = $derived(manager.sessions.get(state.currentId));

  function snapshot() {
    return {
      items: manager.items.map(item => ({ ...item })),
      currentId: manager.currentId,
      loading: manager.loading,
      error: manager.error
    };
  }
  $effect(() => manager.subscribe(() => {
    for (const item of manager.items) if (!(item.id in drafts)) drafts[item.id] = "";
    for (const item of manager.items) if (!(item.id in attachments)) attachments[item.id] = [];
    for (const id of Object.keys(drafts)) if (!manager.items.some(item => item.id === id)) delete drafts[id];
    for (const id of Object.keys(attachments)) if (!manager.items.some(item => item.id === id)) delete attachments[id];
    state = snapshot();
  }));
  $effect(() => {
    const id = state.currentId;
    if (id && current && loadedId !== id) {
      loadedId = id;
      current.loadSkills();
    }
  });

  async function openSessions() {
    launchError = "";
    try { await owner.plugin.openChatSessions(); }
    catch (error) { launchError = error.message; }
  }

  async function exportContext(session, name) {
    const choice = await promptFullContext(app, "export", session.fullContextGap);
    if (!choice) return;
    const file = await exportFullContext(session, name);
    new Notice(`Chat context exported to ${file.path}`);
  }

  async function importContext() {
    const choice = await promptFullContext(app, "import");
    if (!choice) return;
    if (choice.file.size > 64 * 1024 * 1024) throw new Error("Archive exceeds the 64 MiB limit.");
    await importFullContext(manager, owner.plugin, new Uint8Array(await choice.file.arrayBuffer()));
    new Notice("Chat context imported as a new chat.");
  }
</script>

<div class="session-manager">
  {#if state.loading}
    <p>Loading chat sessions...</p>
  {:else if state.error}
    <div role="alert">Chat sessions could not be loaded: {state.error}
      <button onclick={() => manager.retry()}>Retry</button>
    </div>
  {:else}
    {#if launchError}<div class="session-error" role="alert">{launchError}</div>{/if}
    {#each state.items as item (item.id)}
      {#if item.id === state.currentId && current}
        <div class="session-chat">
          <ChatPanel session={current} {app} {owner} title={item.name} sessionCount={state.items.length} onOpenSessions={openSessions} onBranch={turnId => manager.branch(item.id, turnId)}
            onFullExport={() => exportContext(current, item.name)} onFullImport={importContext}
            bind:draft={drafts[item.id]} bind:attachments={attachments[item.id]} />
        </div>
      {/if}
    {/each}
  {/if}
</div>

<style>
  .session-manager { display: flex; flex-direction: column; height: 100%; min-height: 0; gap: 8px; }
  .session-error { color: var(--llms-text-error); }
  .session-chat { flex: 1; min-height: 0; }
</style>
