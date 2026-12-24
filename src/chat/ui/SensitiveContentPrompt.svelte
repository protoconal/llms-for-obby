<script>
  import { MORE_MATCHES_TEXT } from "../../settings/sensitive-matches-view";
  import { readableTextColor } from "../../shared/color-contrast";
  // One pending privacy approval. The parent remounts this per request, so "set as default" starts unchecked each time.
  let { pending, session, unredactedDisclosures, colorOf } = $props();
  let rememberPrivacyDefault = $state(false);
</script>

<section class="queue" role="group" aria-label="Personal information approval">
  <strong>Potential personal information detected</strong>
  <p class="muted">The request may contain sensitive information. Approve once to send it to {pending.destination ?? "the configured chat provider"}.</p>
  <ul class="sensitive-rules">
    {#each pending.rules as rule (rule.ruleId)}
      <li class="sensitive-rule" style="--rule-color: {colorOf(rule)}; --rule-text: {readableTextColor(colorOf(rule))}">
        <div class="rule-head">
          <span class="rule-dot" aria-hidden="true"></span>
          <span class="rule-badge">{rule.name}</span>
          <span class="muted">{rule.count} {rule.count === 1 ? "match" : "matches"}{#if rule.paths?.length}{" in " + rule.paths.join(", ")}{/if}</span>
        </div>
        {#each rule.matches || [] as match, index (index)}
          <div class="rule-match">
            <code class="plain">{match}</code>
            {#if rule.contexts?.[index]}<div class="muted">Context: <code class="plain">{rule.contexts[index]}</code></div>{/if}
          </div>
        {/each}
        {#if rule.moreMatches}<div class="muted">{MORE_MATCHES_TEXT}</div>{/if}
      </li>
    {/each}
  </ul>
  {#if pending.destination === undefined}
    {#each [...new Set(pending.rules.flatMap(rule => rule.paths || []))] as path (path)}
      {#if unredactedDisclosures[path]?.length}
        <p class="disclosure-warning">Already sent unredacted to {unredactedDisclosures[path].join(", ")} in this session: {path}</p>
      {/if}
    {/each}
    {#if pending.rules.some(rule => rule.paths?.length)}
      <label class="default-check">
        <input type="checkbox" bind:checked={rememberPrivacyDefault} />
        <span>Set as default action in this session for:
          {#each [...new Set(pending.rules.flatMap(rule => rule.paths || []))] as path (path)}
            <span class="default-file">{path}</span>
          {/each}
        </span>
      </label>
    {/if}
  {/if}
  <div class="decision-buttons">
    {#if pending.destination === undefined && pending.rules.every(rule => rule.canRedact !== false)}
      <button class="allow" onclick={() => session.redactSensitiveContentPermission(rememberPrivacyDefault)}>Redact and send</button>
    {/if}
    <button class="warn" onclick={() => session.decideSensitiveContentPermission(true, rememberPrivacyDefault)}>Approve once</button>
    <button class="deny" onclick={() => session.decideSensitiveContentPermission(false, rememberPrivacyDefault)}>Block request</button>
  </div>
</section>

<style>
  .sensitive-rules { list-style: none; padding-left: 0; margin: 6px 0; display: flex; flex-direction: column; gap: 8px; }
  .sensitive-rule { padding: 6px 8px; border: 1px solid color-mix(in srgb, var(--rule-color) 45%, transparent); border-left-width: 3px; border-radius: 6px; background: color-mix(in srgb, var(--rule-color) 9%, transparent); }
  .rule-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-bottom: 4px; }
  /* Solid fill in the rule colour; the text is black or white, whichever contrasts more with that colour. */
  .rule-badge { padding: 1px 10px; border-radius: 999px; font-weight: var(--font-semibold); color: var(--rule-text); background: var(--rule-color); }
  .rule-dot { width: 12px; height: 12px; border-radius: 50%; flex: none; background: var(--rule-color); box-shadow: 0 0 0 2px color-mix(in srgb, var(--rule-color) 30%, transparent); }
  .rule-match { margin-top: 4px; }
  .sensitive-rules code { background: var(--background-modifier-hover); padding: 1px 6px; border-radius: 4px; word-break: break-all; }
  .default-check { display: flex; align-items: flex-start; gap: 5px; margin: 6px 0; cursor: pointer; font-size: var(--font-ui-smaller); }
  .default-check input { margin-top: 2px; }
  .default-file { display: block; font-family: var(--font-monospace); overflow-wrap: anywhere; }
  .disclosure-warning { margin: 4px 0; color: var(--llms-text-warning); font-size: var(--font-ui-smaller); }
</style>
