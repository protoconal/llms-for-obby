<script>
  // Searchable note picker for per-note privacy defaults: a combobox over vault notes with keyboard navigation.
  // Pill and muted text styles come from the panel that hosts it.
  let { notes, savedNotes = [], activeNotePath = "", selected, listId, onselect } = $props();

  let noteSearch = $state("");
  let noteMenuOpen = $state(false);
  let noteHighlight = $state(0);

  const MAX_VISIBLE_NOTES = 50;

  const filteredNotes = $derived.by(() => {
    const all = notes || [];
    const query = noteSearch.trim().toLowerCase();
    if (!query) return all;
    return all.filter(path => path.toLowerCase().includes(query));
  });

  const visibleNotes = $derived(filteredNotes.slice(0, MAX_VISIBLE_NOTES));

  function openNoteMenu() {
    noteSearch = "";
    noteHighlight = Math.max(0, visibleNotes.indexOf(selected));
    noteMenuOpen = true;
  }

  function selectNote(path) {
    onselect(path);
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
</script>

<div class="note-combobox">
  <div class="note-picker-row">
    <input
      type="text"
      class="note-search"
      role="combobox"
      aria-label="Search and select note for privacy defaults"
      aria-expanded={noteMenuOpen}
      aria-controls="{listId}"
      aria-autocomplete="list"
      placeholder="Search notes…"
      value={noteMenuOpen ? noteSearch : selected}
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
    <div id="{listId}" class="note-menu" role="listbox" aria-label="Vault notes">
      {#each visibleNotes as path, idx (path)}
        {@const savedCount = savedNotes.find(n => n.path === path)?.rules.length || 0}
        <button
          type="button"
          role="option"
          aria-selected={path === selected}
          class="note-option"
          class:highlighted={idx === noteHighlight}
          class:current={path === selected}
          onmousedown={e => e.preventDefault()}
          onclick={() => selectNote(path)}
        >
          <span class="note-option-path">{path}</span>
          <span class="note-option-badges">
            {#if path === activeNotePath}<span class="pill allow">active</span>{/if}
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

<style>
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
</style>
