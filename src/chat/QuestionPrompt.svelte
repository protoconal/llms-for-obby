<script>
  let { question, onanswer, oncancel } = $props();
  let text = $state("");
  let choice = $state("");
  let selected = $state([]);
</script>

<section class="question" aria-label="Model question">
  <strong>{question.question}</strong>
  <p>Do not enter passwords or secrets.</p>
  {#if question.type === "text"}
    <textarea aria-label="Your answer" maxlength="4000" bind:value={text}></textarea>
    <button disabled={!text.trim()} onclick={() => onanswer(text)}>Submit answer</button>
  {:else if question.type === "boolean"}
    <button onclick={() => onanswer(true)}>Yes</button>
    <button onclick={() => onanswer(false)}>No</button>
  {:else if question.type === "single"}
    {#each question.options as option}
      <label><input type="radio" name="model-question" value={option} bind:group={choice} /> {option}</label>
    {/each}
    <button disabled={!choice} onclick={() => onanswer(choice)}>Submit answer</button>
  {:else}
    {#each question.options as option}
      <label><input type="checkbox" value={option} bind:group={selected} /> {option}</label>
    {/each}
    <button disabled={!selected.length} onclick={() => onanswer(selected)}>Submit answer</button>
  {/if}
  <button onclick={oncancel}>Cancel question</button>
</section>

<style>
  .question { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; max-height: 40%; overflow-y: auto; overflow-wrap: anywhere; padding: 8px; border: 1px solid var(--background-modifier-border); border-radius: 8px; }
  .question p { margin: 0; color: var(--text-muted); font-size: var(--font-ui-smaller); }
  .question textarea { width: 100%; }
  .question label { display: block; }
</style>
