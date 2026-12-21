<script>
  import { SUBPLUGIN_SOURCE } from "../../shared/constants";
  // One pending tool call. The parent remounts this per request, so the scope choice starts at "This Call" each time.
  let { permission, session, idPrefix } = $props();
  let permissionScope = $state("once");
</script>

<section class="queue" role="group" aria-label="Tool permission">
  <strong>Allow this tool call?</strong>
  {#if permission.external}
    <div>Provider: <span class="plain">{permission.provider}</span></div>
    <div>Destination: <span class="plain">{permission.destination}</span></div>
    <div>Tool: <span class="plain">{permission.toolName}</span></div>
    <p class="muted">
      {permission.source === SUBPLUGIN_SOURCE
        ? "This calls trusted code running inside Obsidian with the plugin's privileges."
        : "These arguments will be sent to an external MCP server."}
      Potential personal information is checked separately.
    </p>
    <div>Arguments (JSON):</div>
    <pre class="plain external-args">{permission.argsDisplay}</pre>
  {:else}
    <div class="plain">{permission.toolName}</div>
    {#if permission.argsDisplay}
      <pre class="plain external-args">{permission.argsDisplay}</pre>
    {/if}
    <p class="muted">The tool result may be included in the next chat request. Potential personal information is checked separately.</p>
  {/if}
  <div class="decision-row">
    {#if !permission.external}
      <div class="scope-segment" class:session={permissionScope === "session"} role="radiogroup" aria-label="Tool decision scope">
        <span class="scope-thumb" aria-hidden="true"></span>
        <input type="radio" id="{idPrefix}-scope-once" name="tool-scope-{idPrefix}" value="once" bind:group={permissionScope} />
        <label for="{idPrefix}-scope-once" class:active={permissionScope === "once"}>This Call</label>
        <input type="radio" id="{idPrefix}-scope-session" name="tool-scope-{idPrefix}" value="session" bind:group={permissionScope} />
        <label for="{idPrefix}-scope-session" class:active={permissionScope === "session"}>This Session</label>
      </div>
    {/if}
    <div class="decision-buttons">
      <button class="allow" onclick={() => session.decideToolPermission(true, permission.external ? "once" : permissionScope)}>
        {permission.external || permissionScope === "once" ? "Allow once" : "Allow for session"}
      </button>
      <button class="deny" onclick={() => session.decideToolPermission(false, permission.external ? "once" : permissionScope)}>
        {permission.external || permissionScope === "once" ? "Deny" : "Deny for session"}
      </button>
    </div>
  </div>
</section>

<style>
  .external-args { overflow-wrap: anywhere; max-height: 20em; overflow-y: auto; }
  .decision-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin: 6px 0 0; }
  /* Segmented control: both choices sit in one rounded track and a pill slides under the selected one. The radios stay
     in the DOM (visually hidden) so arrow keys and assistive technology behave as for any radio group. */
  .scope-segment {
    position: relative; display: inline-grid; grid-template-columns: 1fr 1fr; grid-auto-flow: column; align-items: stretch;
    padding: 3px; border-radius: 999px; font-size: var(--font-ui-smaller); user-select: none;
    background: color-mix(in srgb, var(--text-normal) 8%, transparent);
  }
  .scope-segment label { position: relative; z-index: 1; display: flex; align-items: center; justify-content: center; padding: 4px 14px; border-radius: 999px; white-space: nowrap; cursor: pointer; color: var(--text-muted); transition: color 0.2s ease; }
  .scope-segment label.active { color: var(--text-normal); font-weight: var(--font-semibold); }
  .scope-segment input { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; pointer-events: none; }
  .scope-segment input:focus-visible + label { outline: 2px solid var(--interactive-accent); outline-offset: -1px; }
  .scope-thumb {
    position: absolute; top: 3px; bottom: 3px; left: 3px; width: calc(50% - 3px); border-radius: 999px; pointer-events: none;
    /* This Call is a light tint of the accent colour, This Session a dark shade of it. */
    background: color-mix(in srgb, var(--interactive-accent) 40%, white);
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
    transition: transform 0.25s ease, background 0.25s ease;
  }
  .scope-segment:not(.session) label.active { color: #1b1b1f; }
  .scope-segment.session label.active { color: #ffffff; }
  .scope-segment.session .scope-thumb { transform: translateX(100%); background: color-mix(in srgb, var(--interactive-accent) 72%, black); }
</style>
