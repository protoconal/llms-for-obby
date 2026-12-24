<script>
  import { MarkdownRenderer, Notice } from "obsidian";
  import { tick, untrack } from "svelte";
  import QuestionPrompt from "./QuestionPrompt.svelte";
  import ToolActionsPanel from "./ToolActionsPanel.svelte";
  import NoteDefaultsPanel from "./NoteDefaultsPanel.svelte";
  import SentRequests from "./SentRequests.svelte";
  import ToolPermissionPrompt from "./ToolPermissionPrompt.svelte";
  import SensitiveContentPrompt from "./SensitiveContentPrompt.svelte";
  import { MESSAGE_LIMIT } from "../session/chat-attachments";
  import { skillCommand } from "../../vault/skills";
  import { usesActiveNote, usesVault } from "../session/context-mode";
  import { ruleColor } from "../../settings/rule-colors";
  // A rule is identified by the colour set for it under Settings > Privacy (or its deterministic default), as its circle there.
  const colorOf = rule => ruleColor(session.plugin.settings.piiRuleColors, rule.ruleId);
  import { toolNoticeDetails, compactToolArgument } from "../session/tool-display";
  import { isPrivacyNotice } from "../session/notice-kind";
  import { renderGatedMarkdown } from "./remote-media";
  import { remoteMediaGate } from "./remote-media-review";

  let { session, app, owner, onBranch, onFullExport, onFullImport, title = "LLM Chat", sessionCount = 1, onOpenSessions = null,
    draft = $bindable(""), attachments = $bindable([]) } = $props();
  const tooltipId = $props.id();
  const textScales = [85, 100, 115, 130, 150, 175, 200];
  const textScaleKey = "llms-for-vaults:chat-text-scale";
  let textScale = $state(untrack(loadTextScale));

  function loadTextScale() {
    try {
      const saved = app.loadLocalStorage(textScaleKey);
      return textScales.includes(saved) ? saved : 100;
    } catch (error) {
      new Notice(`Could not load chat text size: ${error.message}`);
      return 100;
    }
  }
  function changeTextScale(event) {
    const select = event.currentTarget;
    const scale = Number(select.value);
    try {
      app.saveLocalStorage(textScaleKey, scale);
      textScale = scale;
    } catch (error) {
      select.value = String(textScale);
      new Notice(`Could not save chat text size: ${error.message}`);
    }
  }

  const encoder = new TextEncoder();
  let state = $state.raw(snapshot());
  let menuOpen = $state(false);
  let toolActionsOpen = $state(false);
  let noteDefaultsOpen = $state(false);
  let slashIndex = $state(0);
  let slashDismissed = $state(false);
  let scroller;
  let input;
  let copied = $state(-1);
  let submitting = $state(false);
  let branching = $state(false);
  let branchError = $state("");
  let archiveWorking = $state(false);
  let archiveError = $state("");
  let toolActivityMode = $state("collapsed");
  let privacyNoticesHidden = $state(false);
  function utf8Bytes(text) {
    return encoder.encode(text).length;
  }

  function snapshot() {
    const noteDefaults = [];
    for (const [path, actions] of session.notePiiActions || []) {
      for (const [ruleId, action] of actions) noteDefaults.push({ path, ruleId, action });
    }
    for (const [path, rules] of session.silencedPiiRules || []) {
      for (const ruleId of rules) {
        if (!noteDefaults.some(item => item.path === path && item.ruleId === ruleId)) {
          noteDefaults.push({ path, ruleId, action: "allow" });
        }
      }
    }
    return {
      transcript: session.transcript.map(message => ({
        ...message,
        sentRequests: session.requestTraces?.get(message) || null,
        reasoning: session.reasoningTraces?.get(message) || ""
      })),
      busy: session.busy, dirty: session.dirty, contextMode: session.contextMode,
      skillId: session.skillId, skills: session.skills, hasMessages: session.messages.length > 0,
      queue: session.queue.map(job => ({ ...job })), loading: session.loading, storageError: session.storageError,
      loadFailed: session.loadFailed, toolActivity: session.toolActivity,
      streamingReasoning: session.streamingReasoning, streamingContent: session.streamingContent,
      pendingQuestion: session.pendingQuestion,
      pendingPermission: session.pendingPermission, bypassAskPolicies: session.bypassAskPolicies,
      pendingSensitiveContent: session.pendingSensitiveContent,
      noteDefaults,
      unredactedDisclosures: Object.fromEntries([...(session.unredactedDisclosures || [])].map(([path, origins]) => [path, [...origins]])),
      sessionToolPolicies: [...(session.sessionToolPolicies || [])].map(([toolName, policy]) => ({ toolName, policy })),
      toolActions: session.toolActionsSummary(),
      noteDefaultsSummary: session.noteDefaultsSummary(),
      usage: { ...session.usage },
      chatModels: session.chatModels(),
      selectedChatModel: session.selectedChatModel(),
      conversationBytes: utf8Bytes(session.summary || "") + session.history.reduce(
        (total, message) => total + utf8Bytes(typeof message.content === "string" ? message.content : ""), 0)
    };
  }
  // Streaming emits once per chunk; rebuild the snapshot at most once per interval.
  async function refresh() {
    state = snapshot();
    await tick();
    if (scroller) scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
  }
  $effect(() => {
    let timer = null;
    const unsubscribe = session.subscribe(() => {
      if (timer === null) timer = setTimeout(() => { timer = null; refresh(); }, 50);
    });
    return () => { unsubscribe(); clearTimeout(timer); };
  });

  $effect(() => {
    draft;
    textScale;
    if (input) { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 200) + "px"; }
  });

  const liveContextBytes = $derived(state.conversationBytes + utf8Bytes(draft));

  const slashQuery = $derived.by(() => {
    const match = /^\s*\/([a-zA-Z0-9._-]*)$/.exec(draft);
    return match ? match[1].toLowerCase() : null;
  });

  const slashMatches = $derived.by(() => {
    if (slashQuery === null || slashDismissed) return [];
    return (state.skills || []).filter(skill => {
      const cmd = skillCommand(skill);
      return !slashQuery || cmd.includes(slashQuery) || skill.name.toLowerCase().includes(slashQuery);
    });
  });

  $effect(() => {
    slashQuery;
    slashDismissed = false;
    slashIndex = 0;
  });

  function applySlashSkill(skill, autoSubmit = false) {
    const cmd = skillCommand(skill);
    draft = autoSubmit ? `/${cmd}` : `/${cmd} `;
    slashDismissed = true;
    if (autoSubmit) {
      submit();
    } else {
      input?.focus();
    }
  }

  async function saveAttachment(attachment) {
    attachment.saving = true;
    attachment.error = "";
    try {
      attachment.path = await session.createAttachment(attachment.text);
      attachment.text = "";
    } catch (error) {
      attachment.error = error.message;
    } finally { attachment.saving = false; }
  }
  function onPaste(event) {
    const text = event.clipboardData?.getData("text/plain");
    if (!text || draft.length - (input.selectionEnd - input.selectionStart) + text.length <= MESSAGE_LIMIT) return;
    event.preventDefault();
    const attachment = $state({ text, path: "", error: "", saving: true });
    attachments = [...attachments, attachment];
    saveAttachment(attachment);
  }

  async function submit() {
    const text = draft;
    const selected = attachments.slice();
    if ((!text.trim() && !selected.length) || selected.some(item => !item.path) || submitting || state.loading || state.storageError) return;
    submitting = true;
    try {
      if (await session.send(text, selected.map(item => item.path))) {
        if (draft === text) draft = "";
        attachments = attachments.filter(item => !selected.includes(item));
      }
    }
    finally { submitting = false; }
  }
  function onKey(event) {
    if (slashMatches.length) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        slashIndex = (slashIndex + 1) % slashMatches.length;
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        slashIndex = (slashIndex - 1 + slashMatches.length) % slashMatches.length;
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        slashDismissed = true;
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        applySlashSkill(slashMatches[slashIndex] || slashMatches[0], false);
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        const selected = slashMatches[slashIndex] || slashMatches[0];
        if (selected && skillCommand(selected) !== slashQuery) {
          event.preventDefault();
          applySlashSkill(selected, false);
          return;
        }
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); }
  }
  // Assistant replies are Markdown; render them with Obsidian so links, code and lists match the vault theme.
  // Remote media in a reply stays a placeholder until the user reviews and approves loading it (see remote-media.js).
  const mediaGate = $derived(remoteMediaGate(session.plugin, session, app));
  function markdown(node, text) {
    let generation = 0;
    const render = value => {
      const current = ++generation;
      if (!MarkdownRenderer || !MarkdownRenderer.render) { node.textContent = value; return; }
      renderGatedMarkdown(node, value, (source, staging) => {
        if (current !== generation) return Promise.resolve();
        return MarkdownRenderer.render(app, source, staging, "", owner);
      }, { ...mediaGate, isCurrent: () => current === generation }).catch(() => { if (current === generation) node.textContent = value; });
    };
    render(text);
    return { update: render };
  }
  async function copy(text, index) {
    try { await navigator.clipboard.writeText(text); copied = index; setTimeout(() => { if (copied === index) copied = -1; }, 1200); }
    catch (_) { /* clipboard unavailable */ }
  }
  async function branch(turnId = null) {
    if (branching) return;
    branching = true;
    branchError = "";
    try { await onBranch(turnId); }
    catch (error) { branchError = error.message; }
    finally { branching = false; }
  }
  async function fullContext(action) {
    if (archiveWorking) return;
    archiveWorking = true;
    archiveError = "";
    try { await tick(); await action(); }
    catch (error) { archiveError = error.message; }
    finally { archiveWorking = false; }
  }
  function menu(action) { menuOpen = false; action(); }
  const contexts = [["active", "Active note"], ["retrieval", "Vault embeddings"]];
  function enabled(kind) { return kind === "active" ? usesActiveNote(state.contextMode) : usesVault(state.contextMode); }
  function cycleToolActivity() {
    toolActivityMode = toolActivityMode === "visible" ? "collapsed"
      : toolActivityMode === "collapsed" ? "hidden" : "visible";
  }
  function toolActivityLabel() {
    return toolActivityMode === "visible" ? "Tool calls: visible"
      : toolActivityMode === "collapsed" ? "Tool calls: collapsed" : "Tool calls: hidden";
  }
  // Obsidian styles a global .notice class (toast margins), so the transcript uses its own name.
  const cssRole = (role) => (role === "notice" ? "chat-notice" : role);

  function isToolCallNotice(message) {
    return message?.role === "notice" && typeof message.content === "string" && /^Tool\s+/.test(message.content);
  }
  function toolStatusLabel(status) {
    if (status === "success") return "Succeeded";
    if (status === "failed") return "Failed";
    if (status === "denied") return "Not run";
    if (status === "running") return "Running";
    return "Status unknown";
  }
  function contextLabel(usage) {
    if (!usage.requests) return "No completed chat request";
    if (usage.lastPromptTokens !== null) {
      return `${usage.lastPromptTokens} prompt tokens reported${usage.contextLimit ? ` · ${usage.contextLimit} published token limit` : ""}`;
    }
    return `${usage.contextEstimate} prompt bytes (estimate)${usage.contextLimit ? ` · ${usage.contextLimit} published token limit` : ""}`;
  }
  function costLabel(usage) {
    if (usage.reportedCost === null) return "Cost unavailable";
    return `$${usage.reportedCost.toFixed(6)} reported`;
  }
  function costBadge(usage) {
    return usage.reportedCost === null ? "$—" : `$${usage.reportedCost.toFixed(2)}`;
  }
</script>

<svelte:window onclick={() => (menuOpen = false)} />

<div class="chat" style:--llms-chat-text-scale={textScale / 100}>
  <header>
    <div class="title">
      <span class="dot" class:busy={state.busy} aria-hidden="true"></span>
      {#if onOpenSessions}
        <button class="sessions-launcher" title="Open chat sessions" aria-label="Current chat: {title}. Open chat sessions ({sessionCount})" onclick={onOpenSessions}>
          <strong class="chat-name">{title}</strong>
          <span class="session-count">{sessionCount} <span aria-hidden="true">↗</span></span>
        </button>
      {:else}
        <strong class="chat-name">{title}</strong>
      {/if}
      {#if state.dirty}<span class="badge" title="Unsaved changes">unsaved</span>{/if}
    </div>
    <div class="mode-buttons">
      <button class="tool-activity-mode" title="Change tool call display" onclick={cycleToolActivity}>{toolActivityLabel()}</button>
      <button class="tool-activity-mode" title="Show or hide privacy scan notices in the chat" aria-pressed={privacyNoticesHidden}
        onclick={() => privacyNoticesHidden = !privacyNoticesHidden}>Privacy notices: {privacyNoticesHidden ? "hidden" : "visible"}</button>
    </div>
    <div class="menu-wrap">
      <button class="icon" aria-label="Conversation actions" aria-haspopup="menu" aria-expanded={menuOpen}
        onclick={e => { e.stopPropagation(); menuOpen = !menuOpen; }}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M4 6h16M4 12h16M4 18h16" />
        </svg>
      </button>
      {#if menuOpen}
        <div class="chat-menu" role="menu" tabindex="-1" onclick={e => e.stopPropagation()} onkeydown={e => e.key === "Escape" && (menuOpen = false)}>
          <button role="menuitem" disabled={state.busy || state.queue.length || state.loading || state.storageError} onclick={() => menu(() => session.compact())}>Compact conversation</button>
          <button role="menuitem" disabled={state.busy || state.queue.length || state.loading || state.storageError || !state.hasMessages} onclick={() => menu(() => session.save())}>Sync Chat to Archives</button>
          <button role="menuitem" disabled={state.busy || state.queue.length || state.loading || state.storageError || !state.hasMessages} onclick={() => menu(() => session.saveCopy())}>Backup Snapshot to Archives</button>
          <button role="menuitem" disabled={state.busy || state.queue.length || state.loading || state.storageError || !state.hasMessages} onclick={() => menu(() => session.exportMarkdown())}>Export chat to Markdown</button>
          <button role="menuitem" disabled={archiveWorking || state.busy || state.loading || state.storageError}
            onclick={() => menu(() => fullContext(onFullExport))}>Export full context (zip)…</button>
          <button role="menuitem" disabled={archiveWorking || state.loading}
            onclick={() => menu(() => fullContext(onFullImport))}>Import full context (zip)…</button>
          <button role="menuitem" disabled={state.busy || state.queue.length || state.loading || state.storageError} onclick={() => menu(() => session.restore())}>Restore Chat from Archives</button>
          <button role="menuitem" onclick={() => menu(() => owner.plugin.openSkills())}>Skills</button>
          <hr />
          <button role="menuitem" class="danger" disabled={state.busy || state.queue.length || state.loading || state.storageError} onclick={() => menu(() => session.clear())}>Clear conversation</button>
        </div>
      {/if}
    </div>
  </header>

  <div class="chat-content">
    {#if branchError}<div class="error" role="alert">{branchError}</div>{/if}
    {#if archiveError}<div class="error" role="alert">{archiveError}</div>{/if}
    <ToolActionsPanel
      summary={state.toolActions}
      bind:open={toolActionsOpen}
      onToggle={() => { noteDefaultsOpen = false; state = snapshot(); }}
      onSetSessionPolicy={(toolName, policy) => session.setSessionToolPolicy(toolName, policy)}
      onResetAllSessionPolicies={() => session.resetAllSessionToolPolicies()}
      onToggleAskBypass={() => session.toggleAskBypass()}
    />
    <NoteDefaultsPanel
      summary={state.noteDefaultsSummary}
      bind:open={noteDefaultsOpen}
      onToggle={() => { toolActionsOpen = false; state = snapshot(); }}
      onSetNotePiiAction={(path, ruleId, action) => session.setNotePiiAction(path, ruleId, action)}
      onSetAllNotePiiActions={(path, action) => session.setAllNotePiiActions(path, action)}
      onResetNotePiiAction={(ruleId, path) => session.resetNotePiiAction(ruleId, path)}
      onResetNoteDefaultsForPath={path => session.resetNoteDefaultsForPath(path)}
      onResetAllNotePiiActions={() => session.resetAllNotePiiActions()}
    />
    <div class="subpanels-footer">
      <span>Chat</span>
      <label class="text-size">Text size
        <select value={textScale} onchange={changeTextScale}>
          {#each textScales as scale}
            <option value={scale}>{scale}%</option>
          {/each}
        </select>
      </label>
    </div>

    <div class="transcript" class:hide-privacy={privacyNoticesHidden} bind:this={scroller} aria-live="polite">
    {#if !state.transcript.length}
      <div class="empty">
        <div class="empty-icon">💬</div>
        <p><strong>Ask about your vault</strong></p>
        <p class="muted">Answers use the context source selected below. Press Enter to send, Shift+Enter for a new line.</p>
      </div>
    {/if}
    {#each state.transcript as message, i (i)}
      {#if isToolCallNotice(message)}
        {#if toolActivityMode !== "hidden"}
          {@const tool = toolNoticeDetails(message.content)}
          <details class="tool-activity" open={toolActivityMode === "visible"}>
            <summary>
              {#if tool.argument}<span class="tool-argument" title={tool.argument}>{compactToolArgument(tool.argument)}</span>{/if}
              <span>Tool call: {tool.name}</span>
              <span class="tool-status {message.toolStatus || 'unknown'}">{toolStatusLabel(message.toolStatus)}</span>
            </summary>
            <div class="tool-decision">
              {#if tool.argument}<div class="tool-input"><strong>Input:</strong> {tool.argument}</div>{/if}
              <div><strong>Approval:</strong> {tool.approval}</div>
              {#if tool.scope}<div><strong>Scope:</strong> {tool.scope}</div>{/if}
            </div>
          </details>
        {/if}
      {:else}
      <div class="row {cssRole(message.role)}" class:privacy-notice={isPrivacyNotice(message)}>
        <div class="bubble {cssRole(message.role)}">
          {#if message.role === "assistant"}
            <div class="md" use:markdown={message.content}></div>
          {:else}
            <div class="plain">{message.content}</div>
          {/if}
        </div>
        {#if message.role === "assistant"}
          <div class="row-actions">
            <button class="copy" onclick={() => copy(message.content, i)}>{copied === i ? "Copied" : "Copy"}</button>
            {#if message.turnId}
              <button class="copy" disabled={branching || state.busy || state.queue.length || state.loading || state.storageError}
                aria-label="Branch from this response" onclick={() => branch(message.turnId)}>Branch</button>
            {/if}
          </div>
          {#if message.reasoning}
            <details class="sent-payload">
              <summary>Reasoning</summary>
              <pre class="plain sent-message-body reasoning-body">{message.reasoning}</pre>
            </details>
          {/if}
          {#if message.sentRequests?.length}
            <SentRequests requests={message.sentRequests} />
          {/if}
        {/if}
      </div>
      {/if}
    {/each}
    {#if state.busy}
      {#if state.streamingReasoning}
        <div class="row assistant">
          <details class="sent-payload" open>
            <summary>Reasoning…</summary>
            <pre class="plain sent-message-body reasoning-body">{state.streamingReasoning}</pre>
          </details>
        </div>
      {/if}
      {#if state.streamingContent}
        <div class="row assistant"><div class="bubble assistant"><div class="plain">{state.streamingContent}</div></div></div>
      {:else}
        <div class="row assistant"><div class="bubble assistant typing" aria-label="Thinking"><span></span><span></span><span></span></div></div>
      {/if}
    {/if}
    {#if state.toolActivity && toolActivityMode === "visible"}
      <div class="row chat-notice"><div class="bubble chat-notice">{state.toolActivity}</div></div>
    {:else if state.toolActivity && toolActivityMode === "collapsed"}
      <details class="tool-activity"><summary>Tool activity</summary><div>{state.toolActivity}</div></details>
    {/if}
  </div>

  {#if state.storageError}
    <section class="queue storage-error" role="alert">
      <strong>Chat storage error; queue paused</strong>
      <div>{state.storageError}</div>
      {#if state.loadFailed}
        <div>Restore the queue storage before retrying. Your draft has not been submitted.</div>
        <button onclick={() => session.retryStorage()}>Retry loading</button>
      {:else}
        <button onclick={() => session.retryStorage()}>Retry saving</button>
      {/if}
    </section>
  {/if}
  {#if state.pendingQuestion}
    {#key state.pendingQuestion}
      <QuestionPrompt question={state.pendingQuestion} onanswer={answer => session.answerQuestion(answer)} oncancel={() => session.cancelQuestion()} />
    {/key}
  {/if}
  {#if state.pendingPermission}
    {#key state.pendingPermission}
      <ToolPermissionPrompt permission={state.pendingPermission} {session} idPrefix={tooltipId} />
    {/key}
  {/if}
  {#if state.pendingSensitiveContent}
    {#key state.pendingSensitiveContent}
      <SensitiveContentPrompt pending={state.pendingSensitiveContent} {session}
        unredactedDisclosures={state.unredactedDisclosures} {colorOf} />
    {/key}
  {/if}
  {#if state.queue.length}
    <section class="queue" aria-label="Chat queue">
      <strong>Message queue</strong>
      {#each state.queue as job (job.id)}
        <div class="queue-item">
          <div class="queue-text">
            <div class="queue-head">
              <strong>{job.status}</strong>{#if job.skill}<span class="queue-skill">· {job.skill.name}</span>{/if}
              <span class="queue-note" title={job.activeNotePath || "No active note"}>- Active note: {job.activeNotePath || "None"}</span>
              <span class="queue-embeddings">· Vault embeddings: {usesVault(job.contextMode) ? "On" : "Off"}</span>
            </div>
            <div class="plain">{job.question}</div>
            {#if job.error}<div class="queue-error">{job.error}</div>{/if}
          </div>
          <div class="queue-actions">
            {#if job.status === "failed"}
              <button class="queue-icon retry" aria-label="Retry message" title="Retry" disabled={state.storageError} onclick={() => session.retryJob(job.id)}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" />
                </svg>
              </button>
            {/if}
            {#if job.status !== "running"}
              <button class="queue-icon remove" aria-label="Remove message from queue" title="Remove" disabled={state.storageError} onclick={() => session.removeJob(job.id)}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            {/if}
          </div>
        </div>
      {/each}
    </section>
  {/if}

  <footer>
    <section class="usage-tracker" aria-label="Chat context and usage">
      <div class="stat">
        <button class="stat-button" aria-describedby="{tooltipId}-context">Context · {liveContextBytes} bytes</button>
        <div class="stat-tooltip" id="{tooltipId}-context" role="tooltip">
          <strong>Live local text estimate: {liveContextBytes} UTF-8 bytes</strong>
          <span>Draft, current history message text, and summary only. Excludes selected vault context, retrieval, system instructions, tool schemas, message framing, and queued messages. Automatic compaction may change the history sent.</span>
          <strong>Last chat request</strong>
          <span>{contextLabel(state.usage)}</span>
          <strong>Usage</strong>
          <span>{state.usage.totalTokens ? `${state.usage.totalTokens} reported tokens` : "Provider usage unavailable"} · {state.usage.requests} request{state.usage.requests === 1 ? "" : "s"}</span>
        </div>
      </div>
      <div class="stat">
        <button class="stat-button cost" aria-label="Chat cost: {costLabel(state.usage)}" aria-describedby="{tooltipId}-cost">{costBadge(state.usage)}</button>
        <div class="stat-tooltip" id="{tooltipId}-cost" role="tooltip">
          <strong>Reported Chat Costs</strong>
          <span>{costLabel(state.usage)}. <br>Includes chat and compaction requests only.</span>
        </div>
      </div>
      {#if state.chatModels.length}
        <select class="model-select" aria-label="Chat model"
          title={state.chatModels.find(item => item.value === state.selectedChatModel)?.title || "Chat model"}
          value={state.selectedChatModel}
          disabled={state.chatModels.length <= 1 && !state.selectedChatModel}
          onfocus={() => { state = snapshot(); }}
          onpointerdown={() => { state = snapshot(); }}
          onchange={e => session.selectChatModel(e.currentTarget.value)}>
          {#each state.chatModels as option (option.value)}
            <option value={option.value} title={option.title}>{option.label}</option>
          {/each}
        </select>
      {/if}
    </section>
    <div class="composer">
      {#if slashMatches.length}
        <div class="slash-menu" role="listbox" aria-label="Skill slash commands">
          {#each slashMatches as skill, idx (skill.id)}
            <button
              type="button"
              role="option"
              aria-selected={idx === slashIndex}
              class="slash-option"
              class:selected={idx === slashIndex}
              onmousedown={e => e.preventDefault()}
              onclick={() => applySlashSkill(skill, true)}
            >
              <code class="slash-cmd">/{skillCommand(skill)}</code>
              <span class="slash-name">{skill.name}</span>
              <span class="slash-desc muted">{skill.description}</span>
            </button>
          {/each}
        </div>
      {/if}
      {#each attachments as attachment, index}
        <div class="attachment">
          {#if attachment.path}
            <span>{attachment.path}</span>
          {:else if attachment.saving}
            <span>Saving pasted text as a Markdown note…</span>
          {:else}
            <span role="alert">Could not save paste: {attachment.error}. The paste is retained only while this panel stays open.</span>
            <button type="button" onclick={() => saveAttachment(attachment)}>Retry</button>
          {/if}
          <button type="button" aria-label="Remove attachment {index + 1}" onclick={() => attachments = attachments.filter(item => item !== attachment)}>Remove</button>
        </div>
      {/each}
      {#if attachments.length}
        <span class="attachment-notice">Attachments will be indexed with your configured embedding provider before sending. Retrieval is enabled for this message.</span>
      {/if}
      <textarea rows="1" aria-label="Chat message" placeholder="Message your vault… (type / for skills)" maxlength={MESSAGE_LIMIT} class:scaled-text={textScale !== 100} bind:value={draft} onpaste={onPaste} onkeydown={onKey} bind:this={input}></textarea>
      <div class="actions">
        <div class="chips">
          <div class="segmented" role="group" aria-label="Chat context">
            {#each contexts as [value, label]}
              <button aria-label={label} title={label} aria-pressed={enabled(value)} class:active={enabled(value)}
                onclick={() => session.toggleContext(value)}>
                {#if value === "active"}
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                    <path d="M14 2v6h6M8 13h8M8 17h8" />
                  </svg>
                {:else}
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                    <path d="M3 10h18" />
                  </svg>
                {/if}
                <span class="context-label">{label}</span>
              </button>
            {/each}
          </div>
          {#if state.skillId}
            {@const activeSkill = state.skills.find(item => item.id === state.skillId)}
            {#if activeSkill}
              <button class="active-skill" title="Clear selected skill" onclick={() => session.setSkill("")}>
                /{skillCommand(activeSkill)} ✕
              </button>
            {/if}
          {/if}
        </div>
        <div class="send-actions">
          <span class="character-count">{draft.length} / {MESSAGE_LIMIT}</span>
          {#if state.busy}<button class="stop" title="Cancel the running request" onclick={() => session.stop()}>Stop</button>{/if}
          <button class="send" disabled={submitting || state.loading || state.storageError || (!draft.trim() && !attachments.length) || attachments.some(item => !item.path)} onclick={submit}>{state.busy || state.queue.length ? "Queue" : "Send"}</button>
        </div>
      </div>
    </div>
  </footer>
  </div>
</div>

<style>
  .chat { display: flex; flex-direction: column; height: 100%; min-height: 0; gap: 0; }
  .chat-content { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
  .subpanels-footer { flex: none; display: flex; align-items: center; gap: 8px; padding: 5px 8px 3px;
    border-bottom: 1px solid var(--background-modifier-border); background: var(--background-primary);
    color: var(--text-muted); font-size: var(--font-ui-smaller); letter-spacing: 0.06em; text-transform: uppercase; }
  .subpanels-footer::after { content: ""; flex: 1; height: 1px; background: var(--background-modifier-border); opacity: 0.6; }
  .text-size { order: 1; display: flex; align-items: center; gap: 6px; letter-spacing: normal; text-transform: none; }
  .text-size select { height: auto; font-size: inherit; }
  header { container-type: inline-size; display: flex; align-items: center; justify-content: space-between; padding: 6px 4px 8px; border-bottom: 1px solid var(--background-modifier-border); }
  .title { display: flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; }
  .chat-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; font-size: var(--font-ui-large); }
  /* The pill never takes more than 30% of the header width; the name inside is cut with an ellipsis. */
  .sessions-launcher { display: flex; align-items: center; gap: 8px; min-width: 0; max-width: 30cqw; height: auto; padding: 4px 10px; color: var(--text-normal);
    background: var(--background-secondary); border: 1px solid var(--background-modifier-border); border-radius: 8px; box-shadow: none; cursor: pointer; }
  .sessions-launcher:hover, .sessions-launcher:focus-visible { border-color: var(--interactive-accent); background: var(--background-modifier-hover); }
  .session-count { flex: none; color: var(--text-muted); font-size: var(--font-ui-smaller); }
  .dot { flex: none; }
  .badge { flex: none; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--color-green, #4caf50); }
  .dot.busy { background: var(--color-orange, #ff9800); animation: pulse 1s ease-in-out infinite; }
  .badge { font-size: var(--font-ui-smaller); color: var(--llms-text-warning); border: 1px solid currentColor; border-radius: 10px; padding: 0 7px; }
  .menu-wrap { position: relative; }
  .icon { background: transparent; box-shadow: none; border: none; font-size: 18px; line-height: 1; padding: 4px 8px; color: var(--text-muted); cursor: pointer; }
  .icon:hover { color: var(--text-normal); background: var(--background-modifier-hover); }
  .icon.small { font-size: 12px; padding: 2px 6px; }
  /* Not ".menu": Obsidian styles that class globally for its context menus (max-height: 100%, overflow: hidden). */
  .chat-menu { position: absolute; right: 0; top: 100%; z-index: 10; min-width: 190px; padding: 4px; display: flex; flex-direction: column;
    background: var(--background-primary); border: 1px solid var(--background-modifier-border); border-radius: 8px; box-shadow: var(--shadow-s); }
  .chat-menu button { text-align: left; background: transparent; box-shadow: none; border: none; padding: 6px 10px; height: auto; border-radius: 5px; cursor: pointer; }
  .chat-menu button:hover:not(:disabled) { background: var(--background-modifier-hover); }
  .chat-menu button:disabled { opacity: 0.45; cursor: default; }
  .chat-menu .danger { color: var(--llms-text-error); }
  .chat-menu hr { margin: 4px 0; border: none; border-top: 1px solid var(--background-modifier-border); }

  .mode-buttons { display: flex; flex: none; flex-direction: column; align-items: flex-end; margin: 0 4px; }
  .tool-activity-mode { background: transparent; box-shadow: none; border: none; height: auto; padding: 4px 6px;
    color: var(--text-muted); font-size: var(--font-ui-smaller); cursor: pointer; }
  .tool-activity { align-self: stretch; box-sizing: border-box; color: var(--text-muted); font-size: calc(var(--font-ui-small) * var(--llms-chat-text-scale));
    border: 1px solid var(--background-modifier-border); border-radius: 8px; padding: 5px 8px; }
  .tool-activity summary { cursor: pointer; overflow-wrap: anywhere; }
  .tool-status { display: inline-block; margin-left: 6px; padding: 0 6px; border: 1px solid var(--background-modifier-border); border-radius: 999px; }
  .tool-status.success { color: var(--llms-text-success); }
  .tool-status.failed, .tool-status.denied { color: var(--llms-text-error); }
  .tool-argument { float: right; margin-left: 8px; color: var(--text-muted); white-space: nowrap; }
  .tool-input { white-space: pre-wrap; }
  .tool-decision { padding: 4px 0 0 16px; overflow-wrap: anywhere; }

  .transcript { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding: 12px 4px;
    font-size: calc(1em * var(--llms-chat-text-scale)); }
  .empty { margin: auto; text-align: center; max-width: 260px; color: var(--text-muted); }
  .empty p { margin: 4px 0; }
  .empty-icon { font-size: 32px; opacity: 0.7; }
  .chat :global(.muted) { color: var(--text-muted); font-size: var(--font-ui-small); }
  .row { display: flex; flex-direction: column; gap: 2px; max-width: 100%; }
  .row.user { align-items: flex-end; }
  .row.assistant, .row.error { align-items: flex-start; }
  .row.chat-notice { align-items: center; }
  .bubble { max-width: 94%; padding: 8px 12px; border-radius: 14px; line-height: 1.5; user-select: text; overflow-wrap: anywhere; }
  .bubble.user { background: var(--llms-accent-fill); color: var(--text-on-accent); border-bottom-right-radius: 4px; }
  .bubble.assistant { background: var(--background-secondary); border-bottom-left-radius: 4px; }
  .bubble.error { background: var(--llms-error-fill); color: var(--text-on-accent); border-bottom-left-radius: 4px; }
  .bubble.chat-notice { color: var(--text-muted); font-size: calc(var(--font-ui-small) * var(--llms-chat-text-scale)); }
  .row.privacy-notice { background: transparent; padding: 0; }
  .transcript.hide-privacy .row.privacy-notice { display: none; }
  .bubble.chat-notice { background: var(--llms-surface-sunken); border-radius: 8px; padding: 4px 10px; }
  .chat :global(.plain) { white-space: pre-wrap; }
  .md > :global(:first-child) { margin-top: 0; }
  .md > :global(:last-child) { margin-bottom: 0; }
  .md :global(pre) { overflow-x: auto; }
  .row-actions { display: flex; align-items: center; gap: 6px; }
  .copy { background: transparent; box-shadow: none; border: none; height: auto; padding: 0 6px; font-size: var(--font-ui-smaller); color: var(--text-muted); cursor: pointer; opacity: 0; transition: opacity 0.15s; }
  .row:hover .copy, .copy:focus-visible { opacity: 1; }
  .chat :global(.sent-payload) { max-width: 94%; margin-top: 2px; padding: 4px 8px; border: 1px solid var(--background-modifier-border);
    border-radius: 8px; background: var(--background-primary); color: var(--text-muted); font-size: calc(var(--font-ui-smaller) * var(--llms-chat-text-scale)); }
  .chat :global(.sent-payload > summary) { cursor: pointer; }
  .chat :global(.sent-message-body) { margin: 4px 0 0; max-height: 16em; overflow: auto; overflow-wrap: anywhere; user-select: text;
    font-size: calc(var(--font-ui-smaller) * var(--llms-chat-text-scale)); }
  .reasoning-body { max-height: 8em; }
  .chat :global(.queue > .decision-buttons) { margin-top: 8px; }
  .chat :global(.decision-buttons) { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; margin-left: auto; }
  /* Shared with the prompt and inspector components, so these reach into them but stay scoped to this panel. */
  /* Green allows and red denies, taken from the theme so they follow light and dark modes. */
  .chat :global(.decision-buttons button.allow) { color: var(--llms-text-success); background: color-mix(in srgb, var(--color-green) 14%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-green) 45%, transparent); }
  .chat :global(.decision-buttons button.deny) { color: var(--llms-text-error); background: color-mix(in srgb, var(--color-red) 14%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-red) 45%, transparent); }
  .chat :global(.decision-buttons button.warn) { color: var(--llms-text-warning); background: color-mix(in srgb, var(--color-orange) 14%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-orange) 45%, transparent); }
  .chat :global(.decision-buttons button.warn:hover) { background: color-mix(in srgb, var(--color-orange) 24%, transparent); }
  .chat :global(.decision-buttons button.allow:hover) { background: color-mix(in srgb, var(--color-green) 24%, transparent); }
  .chat :global(.decision-buttons button.deny:hover) { background: color-mix(in srgb, var(--color-red) 24%, transparent); }
  .typing { display: flex; gap: 4px; padding: 12px 14px; }
  .typing span { width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted); animation: bounce 1.2s infinite ease-in-out; }
  .typing span:nth-child(2) { animation-delay: 0.15s; }
  .typing span:nth-child(3) { animation-delay: 0.3s; }

  .chat :global(.queue) { max-height: 30%; overflow-y: auto; padding: 8px; border: 1px solid var(--background-modifier-border); border-radius: 8px; background: var(--llms-surface-sunken); font-size: var(--font-ui-small); }
  .queue-item { display: flex; align-items: flex-start; gap: 6px; margin-top: 6px; padding: 6px 8px; border-radius: 8px; background: var(--background-secondary); }
  .queue-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .queue-actions { display: flex; flex-direction: column; gap: 4px; margin-left: auto; flex: none; }
  .queue-icon { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; }
  .queue-icon.retry { --tone: var(--text-accent); }
  .queue-icon.remove { --tone: var(--color-red); }
  .queue-icon.retry, .queue-icon.remove { color: color-mix(in srgb, var(--tone) var(--llms-tone-strength), var(--text-normal)); background: color-mix(in srgb, var(--tone) 14%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tone) 45%, transparent); }
  .queue-icon.retry:hover:not(:disabled), .queue-icon.remove:hover:not(:disabled) { background: color-mix(in srgb, var(--tone) 24%, transparent); }
  .queue-head { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
  .queue-note { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-muted); }
  .queue-embeddings { flex: none; white-space: nowrap; color: var(--text-muted); }
  .queue-error, .storage-error { color: var(--llms-text-error); }

  footer { display: flex; flex-direction: column; gap: 8px; padding-top: 8px; border-top: 1px solid var(--background-modifier-border); }
  .usage-tracker { position: relative; display: flex; align-items: center; gap: 6px; }
  .stat-button { height: 28px; padding: 0 10px; border: 1px solid var(--background-modifier-border); border-radius: 999px;
    background: var(--background-secondary); box-shadow: none; color: var(--text-muted); font-size: var(--font-ui-smaller); }
  .stat-button:hover, .stat-button:focus-visible { color: var(--text-normal); border-color: var(--interactive-accent); }
  .stat-button.cost { min-width: 28px; color: var(--llms-text-accent); font-variant-numeric: tabular-nums; }
  .model-select { margin-left: auto; height: 28px; padding: 0 24px 0 10px; min-width: 0; max-width: 220px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    border: 1px solid var(--background-modifier-border); border-radius: 999px;
    background-color: var(--background-secondary); color: var(--text-normal); font-size: var(--font-ui-smaller); }
  .model-select:hover, .model-select:focus-visible { border-color: var(--interactive-accent); }
  .stat-tooltip { display: none; position: absolute; bottom: calc(100% + 6px); left: 0; z-index: 20; width: min(320px, 100%);
    box-sizing: border-box; flex-direction: column; gap: 4px; padding: 10px; border: 1px solid var(--background-modifier-border);
    border-radius: 8px; background: var(--background-primary); box-shadow: var(--shadow-s); color: var(--text-muted);
    font-size: var(--font-ui-smaller); line-height: 1.4; overflow-wrap: anywhere; }
  .stat-tooltip strong { color: var(--text-normal); }
  .stat:hover .stat-tooltip, .stat:focus-within .stat-tooltip { display: flex; }
  .usage-tracker:has(.stat:hover) .stat:not(:hover) .stat-tooltip { display: none; }
  .chips { display: flex; flex: 1 1 auto; flex-wrap: wrap; gap: 6px; align-items: center; }
  .segmented { display: inline-flex; background: var(--background-secondary); border-radius: 8px; padding: 2px; }
  .segmented button { display: inline-flex; align-items: center; gap: 4px; background: transparent; box-shadow: none; border: none; height: auto; padding: 3px 9px; font-size: var(--font-ui-smaller); color: var(--text-muted); border-radius: 6px; cursor: pointer; white-space: nowrap; }
  .segmented button.active { background: var(--llms-success-fill); color: var(--text-on-accent); box-shadow: var(--shadow-s); }
  .active-skill { height: auto; padding: 3px 9px; font-size: var(--font-ui-smaller); }
  .active-skill { color: var(--llms-text-accent); border: 1px solid currentColor; }
  .composer { container: composer / inline-size; position: relative; display: flex; flex-direction: column; gap: 6px; padding: 8px; border: 1px solid var(--background-modifier-border); border-radius: 12px; background: var(--background-primary); }
  @container composer (max-width: 400px) {
    .context-label { display: none; }
  }
  .slash-menu { position: absolute; bottom: calc(100% + 6px); left: 0; right: 0; z-index: 20; max-height: 220px; overflow-y: auto;
    display: flex; flex-direction: column; gap: 2px; padding: 4px;
    background: var(--background-primary); border: 1px solid var(--background-modifier-border); border-radius: 8px; box-shadow: var(--shadow-s); }
  .slash-option { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; width: 100%; height: auto; padding: 5px 8px;
    text-align: left; background: transparent; border: none; border-radius: 6px; box-shadow: none; color: var(--text-normal); cursor: pointer; }
  .slash-option:hover, .slash-option.selected { background: var(--background-modifier-hover); }
  .slash-cmd { color: var(--llms-text-accent); font-size: var(--font-ui-small); }
  .slash-name { font-size: var(--font-ui-small); font-weight: var(--font-semibold); }
  .slash-desc { flex: 1 1 100%; font-size: var(--font-ui-smaller); }
  .composer:focus-within { border-color: var(--interactive-accent); box-shadow: 0 0 0 2px var(--background-modifier-active-hover, transparent); }
  textarea { width: 100%; resize: none; border: none; background: transparent; box-shadow: none; padding: 2px 4px; max-height: 200px; }
  textarea.scaled-text { font-size: calc(var(--font-ui-small) * var(--llms-chat-text-scale)); }
  textarea:focus { box-shadow: none; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .send-actions { display: flex; margin-left: auto; align-items: center; gap: 8px; }
  .character-count { color: var(--text-muted); font-size: var(--font-ui-smaller); }
  .attachment { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: var(--font-ui-smaller); }
  .attachment span { flex: 1; overflow-wrap: anywhere; }
  .attachment button { height: auto; padding: 3px 6px; }
  .attachment-notice { color: var(--text-muted); font-size: var(--font-ui-smaller); }
  .send { background: var(--llms-accent-fill); color: var(--text-on-accent); }
  .send:disabled { opacity: 0.5; }

  @keyframes pulse { 50% { opacity: 0.35; } }
  @keyframes bounce { 0%, 80%, 100% { transform: translateY(0); opacity: 0.4; } 40% { transform: translateY(-4px); opacity: 1; } }
</style>
