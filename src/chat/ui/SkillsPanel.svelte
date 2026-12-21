<script>
  import { SKILLS_FOLDER, skillCommand } from "../../vault/skills";

  let {
    pluginDir = "",
    loadSkills,
    saveSkill,
    deleteSkill,
    useSkillInChat,
    openSkillFile
  } = $props();

  let skills = $state([]);
  let loading = $state(true);
  let working = $state(false);
  let error = $state("");
  let filter = $state("all");
  let deletingId = $state("");

  let formOpen = $state(false);
  let editingId = $state("");
  let name = $state("");
  let source = $state("vault");
  let context = $state("active");
  let description = $state("");
  let instructions = $state("");

  const contextLabels = {
    active: "Active note",
    retrieval: "Vault embeddings",
    none: "No vault context"
  };

  const sourceLabels = {
    builtin: "Built-in",
    vault: "Vault",
    plugin: "Plugin"
  };

  const filteredSkills = $derived.by(() => {
    if (filter === "all") return skills;
    return skills.filter(skill => (skill.source || (skill.custom ? "vault" : "builtin")) === filter);
  });

  const counts = $derived.by(() => {
    const result = { all: skills.length, builtin: 0, vault: 0, plugin: 0 };
    for (const skill of skills) {
      const key = skill.source || (skill.custom ? "vault" : "builtin");
      if (key in result) result[key]++;
    }
    return result;
  });

  async function refresh() {
    loading = true;
    error = "";
    try {
      skills = await loadSkills();
    } catch (failure) {
      error = failure.message;
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    refresh();
  });

  function startCreate() {
    editingId = "";
    name = "";
    source = "vault";
    context = "active";
    description = "";
    instructions = "";
    deletingId = "";
    error = "";
    formOpen = true;
  }

  function startEdit(skill) {
    editingId = skill.id;
    name = skill.name;
    source = skill.source === "plugin" ? "plugin" : "vault";
    context = skill.context || "active";
    description = skill.description === "Custom skill" ? "" : (skill.description || "");
    instructions = skill.instructions || "";
    deletingId = "";
    error = "";
    formOpen = true;
  }

  function cancelForm() {
    formOpen = false;
    editingId = "";
    error = "";
  }

  async function submitForm(event) {
    event.preventDefault();
    if (working) return;
    working = true;
    error = "";
    try {
      await saveSkill({
        name,
        description,
        context,
        instructions,
        source,
        existingId: editingId
      });
      formOpen = false;
      editingId = "";
      skills = await loadSkills();
    } catch (failure) {
      error = failure.message;
    } finally {
      working = false;
    }
  }

  async function confirmDelete(skill) {
    if (working) return;
    working = true;
    error = "";
    try {
      await deleteSkill(skill);
      deletingId = "";
      if (editingId === skill.id) cancelForm();
      skills = await loadSkills();
    } catch (failure) {
      error = failure.message;
    } finally {
      working = false;
    }
  }

  async function runAction(action) {
    if (working) return;
    working = true;
    error = "";
    try {
      await action();
    } catch (failure) {
      error = failure.message;
    } finally {
      working = false;
    }
  }
</script>

<div class="skills-pane">
  <header class="pane-header">
    <div>
      <div class="eyebrow">YOUR WORKSPACE</div>
      <h2>Skills</h2>
      <p>Reusable instructions paired with a default context mode.</p>
    </div>
    <div class="header-actions">
      <button type="button" disabled={working || loading} onclick={refresh}>Refresh</button>
      <button type="button" class="primary" disabled={working} onclick={startCreate}>+ Register skill</button>
    </div>
  </header>

  <details class="guide-card">
    <summary>How skills work &amp; where they are stored</summary>
    <div class="guide-body">
      <p>
        A <strong>skill</strong> adds reusable instructions to the chat system prompt and pairs them with a default context mode
        (<code>active</code> for the current note, <code>retrieval</code> for vault embeddings, or <code>none</code>).
        Type <code>/skill-name</code> in chat to invoke any skill directly on the currently opened note.
        Vault notes and excerpts are still treated as data, not instructions.
      </p>
      <ul>
        <li><strong>Built-in</strong>: bundled with the plugin and always available.</li>
        <li><strong>Vault</strong> (<code>{SKILLS_FOLDER}/</code>): Markdown files inside your vault, searchable and synced like regular notes.</li>
        <li><strong>Plugin folder</strong> (<code>{pluginDir || ".obsidian/plugins/llms-for-obsidian/skills"}/</code>): Markdown files stored outside your vault notes, search, and sync.</li>
      </ul>
      <p class="muted">Markdown file format (file name becomes the skill name):</p>
      <pre class="format-example">---
description: Short summary shown in pickers
context: active
---

Write your reusable instructions here.</pre>
    </div>
  </details>

  {#if error}
    <div class="error" role="alert">{error}</div>
  {/if}

  {#if formOpen}
    <form class="skill-form" onsubmit={submitForm}>
      <div class="form-head">
        <strong>{editingId ? "Edit skill" : "Register new skill"}</strong>
        <button type="button" class="ghost" disabled={working} onclick={cancelForm}>Cancel</button>
      </div>
      <div class="field">
        <label for="skill-name">Skill name</label>
        <input id="skill-name" type="text" maxlength="100" placeholder="e.g. Meeting notes summary" bind:value={name} required />
      </div>
      <div class="field-row">
        <div class="field">
          <label for="skill-source">Location</label>
          <select id="skill-source" bind:value={source} disabled={!!editingId}>
            <option value="vault">Vault ({SKILLS_FOLDER}/)</option>
            <option value="plugin">Plugin folder (hidden from notes)</option>
          </select>
        </div>
        <div class="field">
          <label for="skill-context">Context mode</label>
          <select id="skill-context" bind:value={context}>
            <option value="active">Active note (active)</option>
            <option value="retrieval">Vault embeddings (retrieval)</option>
            <option value="none">No vault context (none)</option>
          </select>
        </div>
      </div>
      <div class="field">
        <label for="skill-description">Description</label>
        <input id="skill-description" type="text" maxlength="200" placeholder="Short summary shown in chat &amp; command pickers" bind:value={description} />
      </div>
      <div class="field">
        <label for="skill-instructions">Instructions</label>
        <textarea id="skill-instructions" rows="5" placeholder="Reusable instructions sent to the model when this skill is selected..." bind:value={instructions} required></textarea>
      </div>
      <div class="form-actions">
        <button type="submit" class="primary" disabled={working || !name.trim() || !instructions.trim()}>
          {editingId ? "Save changes" : "Register skill"}
        </button>
        <button type="button" disabled={working} onclick={cancelForm}>Cancel</button>
      </div>
    </form>
  {/if}

  <div class="filter-bar" role="tablist" aria-label="Filter skills by source">
    {#each [["all", "All"], ["builtin", "Built-in"], ["vault", "Vault"], ["plugin", "Plugin"]] as [key, label]}
      <button
        type="button"
        role="tab"
        aria-selected={filter === key}
        class="filter-tab"
        class:active={filter === key}
        onclick={() => { filter = key; }}
      >
        {label} <span class="count">{counts[key]}</span>
      </button>
    {/each}
  </div>

  {#if loading}
    <p class="muted">Loading skills...</p>
  {:else if !filteredSkills.length}
    <div class="empty muted">
      No {filter === "all" ? "" : `${sourceLabels[filter].toLowerCase()} `}skills found. Click <strong>+ Register skill</strong> to create one.
    </div>
  {:else}
    <div class="skill-list" aria-label="Registered skills">
      {#each filteredSkills as skill (skill.id)}
        {@const skillSource = skill.source || (skill.custom ? "vault" : "builtin")}
        <section class="skill-card" aria-label={skill.name}>
          <div class="skill-head">
            <div class="skill-title">
              <strong>{skill.name}</strong>
              <code class="pill">/{skillCommand(skill)}</code>
              <span class="pill source-{skillSource}">{sourceLabels[skillSource] || skillSource}</span>
              <span class="pill">{contextLabels[skill.context] || skill.context}</span>
            </div>
            <button
              type="button"
              class="use-btn"
              disabled={working}
              onclick={() => runAction(() => useSkillInChat(skill))}
            >
              Use in chat →
            </button>
          </div>
          {#if skill.description}
            <p class="skill-desc">{skill.description}</p>
          {/if}
          {#if skill.path}
            <div class="skill-path muted"><code>{skill.path}</code></div>
          {/if}
          <details class="instructions-preview">
            <summary>Inspect instructions</summary>
            <pre>{skill.instructions}</pre>
          </details>
          {#if skill.custom}
            <div class="card-actions">
              {#if skillSource === "vault"}
                <button type="button" disabled={working} onclick={() => runAction(() => openSkillFile(skill))}>Open file</button>
              {/if}
              <button type="button" disabled={working} onclick={() => startEdit(skill)}>Edit</button>
              {#if deletingId === skill.id}
                <button type="button" class="danger" disabled={working} onclick={() => confirmDelete(skill)}>Confirm delete?</button>
                <button type="button" disabled={working} onclick={() => { deletingId = ""; }}>Cancel</button>
              {:else}
                <button type="button" class="danger" disabled={working} onclick={() => { deletingId = skill.id; error = ""; }}>Delete</button>
              {/if}
            </div>
          {/if}
        </section>
      {/each}
    </div>
  {/if}
</div>

<style>
  .skills-pane {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    gap: 10px;
    overflow-y: auto;
    padding-bottom: 12px;
  }
  .pane-header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }
  .eyebrow {
    color: var(--text-muted);
    font-size: var(--font-ui-smaller);
    letter-spacing: 0.06em;
  }
  h2 {
    margin: 2px 0;
    font-size: var(--font-ui-large);
  }
  .pane-header p {
    margin: 0;
    color: var(--text-muted);
    font-size: var(--font-ui-small);
  }
  .header-actions {
    display: flex;
    gap: 6px;
    flex: none;
  }
  .primary {
    background: var(--interactive-accent);
    color: var(--text-on-accent);
  }
  .ghost {
    background: transparent;
    box-shadow: none;
    color: var(--text-muted);
  }
  .danger {
    color: var(--text-error);
  }
  .error {
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--text-error);
    color: var(--text-error);
    font-size: var(--font-ui-small);
  }

  .guide-card {
    padding: 8px 10px;
    border: 1px solid var(--background-modifier-border);
    border-left: 3px solid var(--interactive-accent);
    border-radius: 8px;
    background: var(--background-secondary);
    font-size: var(--font-ui-small);
  }
  .guide-card > summary {
    cursor: pointer;
    font-weight: var(--font-semibold);
  }
  .guide-body {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 8px;
    line-height: 1.45;
  }
  .guide-body p, .guide-body ul {
    margin: 0;
  }
  .guide-body ul {
    padding-left: 18px;
  }
  .format-example {
    margin: 0;
    padding: 8px;
    border-radius: 6px;
    background: var(--background-primary);
    border: 1px solid var(--background-modifier-border);
    font-size: var(--font-ui-smaller);
    overflow-x: auto;
  }

  .skill-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--interactive-accent);
    border-radius: 10px;
    background: var(--background-secondary);
  }
  .form-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .field-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .field-row .field {
    flex: 1 1 180px;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .field label {
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
  }
  .field input, .field select, .field textarea {
    width: 100%;
    box-sizing: border-box;
  }
  .form-actions {
    display: flex;
    gap: 6px;
  }

  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .filter-tab {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: auto;
    padding: 4px 9px;
    border-radius: 999px;
    font-size: var(--font-ui-smaller);
    background: var(--background-secondary);
    color: var(--text-muted);
    border: 1px solid var(--background-modifier-border);
    box-shadow: none;
    cursor: pointer;
  }
  .filter-tab.active {
    background: var(--interactive-accent);
    color: var(--text-on-accent);
    border-color: var(--interactive-accent);
  }
  .count {
    opacity: 0.85;
  }

  .skill-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .skill-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border: 1px solid var(--background-modifier-border);
    border-radius: 10px;
    background: var(--background-secondary);
  }
  .skill-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .skill-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .use-btn {
    height: auto;
    padding: 3px 9px;
    font-size: var(--font-ui-smaller);
  }
  .skill-desc {
    margin: 0;
    font-size: var(--font-ui-small);
    line-height: 1.4;
  }
  .skill-path {
    overflow-wrap: anywhere;
  }
  .instructions-preview {
    padding: 4px 8px;
    border: 1px solid var(--background-modifier-border);
    border-radius: 6px;
    background: var(--background-primary);
    font-size: var(--font-ui-smaller);
  }
  .instructions-preview > summary {
    cursor: pointer;
    color: var(--text-muted);
  }
  .instructions-preview pre {
    margin: 6px 0 2px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
    font-size: var(--font-ui-smaller);
  }
  .card-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .card-actions button {
    height: auto;
    padding: 3px 8px;
    font-size: var(--font-ui-smaller);
  }
  .empty {
    padding: 14px 10px;
    border: 1px dashed var(--background-modifier-border);
    border-radius: 8px;
    text-align: center;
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
    border: 1px solid var(--background-modifier-border);
    color: var(--text-muted);
    background: var(--background-primary);
  }
  .pill.source-builtin {
    color: var(--text-muted);
  }
  .pill.source-vault {
    color: var(--color-green, #4caf50);
    border-color: currentColor;
  }
  .pill.source-plugin {
    color: var(--text-accent);
    border-color: currentColor;
  }
</style>
