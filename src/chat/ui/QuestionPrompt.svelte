<script>
  let { question, onanswer, oncancel } = $props();
  let text = $state("");
  let choice = $state("");
  let selected = $state([]);
  const currentAnswer = $derived(question.type === "text" ? text : question.type === "single" ? choice : selected);
  const answerReady = $derived(question.type === "text" ? !!text.trim() : question.type === "single" ? !!choice : selected.length > 0);
</script>

<section class="question" aria-label="Model question">
  <strong>{question.question}</strong>
  <p>Do not enter passwords or secrets.</p>
  {#if question.type === "text"}
    <textarea aria-label="Your answer" maxlength="4000" bind:value={text}></textarea>
  {:else if question.type === "single"}
    {#each question.options as option}
      <label><input type="radio" name="model-question" value={option} bind:group={choice} /> {option}</label>
    {/each}
  {:else if question.type !== "boolean"}
    {#each question.options as option}
      <label><input type="checkbox" value={option} bind:group={selected} /> {option}</label>
    {/each}
  {/if}
  <div class="actions">
    {#if question.type === "boolean"}
      <button class="yes" onclick={() => onanswer(true)}>Yes</button>
      <button class="no" onclick={() => onanswer(false)}>No</button>
    {:else}
      <button class="yes" disabled={!answerReady} onclick={() => onanswer(currentAnswer)}>Submit answer</button>
    {/if}
    <button class="cancel" onclick={oncancel}>Cancel question</button>
  </div>
</section>

<style>
  .question { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; max-height: 40%; overflow-y: auto; overflow-wrap: anywhere; padding: 8px; border: 1px solid var(--background-modifier-border); border-radius: 8px; }
  .question p { margin: 0; color: var(--text-muted); font-size: var(--font-ui-smaller); }
  .question textarea { width: 100%; }
  .question label { display: block; }
  .actions { align-self: stretch; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
  .actions button.yes { --tone: var(--color-green); }
  .actions button.no { --tone: var(--color-red); }
  .actions button.cancel { --tone: var(--color-orange); }
  .actions button { color: color-mix(in srgb, var(--tone) var(--llms-tone-strength), var(--text-normal)); background: color-mix(in srgb, var(--tone) 14%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tone) 45%, transparent); }
  .actions button:hover:not(:disabled) { background: color-mix(in srgb, var(--tone) 24%, transparent); }
</style>
