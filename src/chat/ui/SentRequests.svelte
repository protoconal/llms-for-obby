<script>
  // The exact messages each provider request carried for one reply, with which notes went unredacted.
  let { requests } = $props();
</script>

<details class="sent-payload">
  <summary>Sent to provider ({requests.length} request{requests.length === 1 ? "" : "s"} · {requests.at(-1).model})</summary>
  {#each requests as req, reqIndex (reqIndex)}
    <div class="sent-request">
      <div class="sent-request-meta">
        <strong>Request {reqIndex + 1}</strong> · {req.model} · {req.messages.length} message{req.messages.length === 1 ? "" : "s"}{#if req.toolNames?.length} · {req.toolNames.length} tool{req.toolNames.length === 1 ? "" : "s"}{/if}
        {#if req.unredactedPaths?.length}
          <span class="disclosure-badge unredacted">Unredacted: {req.unredactedPaths.join(", ")} -> {req.providerOrigin}</span>
        {:else if req.redactedPaths?.length}
          <span class="disclosure-badge redacted">Redacted: {req.redactedPaths.join(", ")}</span>
        {/if}
      </div>
      {#each req.messages as sentMsg, msgIndex (msgIndex)}
        <details class="sent-message">
          <summary>[{msgIndex + 1}] {sentMsg.role}{sentMsg.tool_name ? ` (${sentMsg.tool_name})` : ""}{sentMsg.tool_calls?.length ? ` (${sentMsg.tool_calls.length} tool call${sentMsg.tool_calls.length === 1 ? "" : "s"})` : ""}</summary>
          <pre class="plain sent-message-body">{typeof sentMsg.content === "string" && !sentMsg.tool_calls?.length ? sentMsg.content : JSON.stringify(sentMsg, null, 2)}</pre>
        </details>
      {/each}
    </div>
  {/each}
</details>

<style>
  .sent-request { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--background-modifier-border); display: flex; flex-direction: column; gap: 4px; }
  .sent-request-meta { color: var(--text-muted); overflow-wrap: anywhere; }
  .sent-message { padding: 3px 6px; border: 1px solid var(--background-modifier-border); border-radius: 6px; background: var(--background-secondary); }
  .sent-message > summary { cursor: pointer; color: var(--text-normal); }
  .disclosure-badge { display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 10px; font-size: var(--font-ui-smaller); }
  .disclosure-badge.unredacted { color: var(--text-warning, var(--text-error)); border: 1px solid currentColor; }
  .disclosure-badge.redacted { color: var(--color-green, #4caf50); border: 1px solid currentColor; }
</style>
