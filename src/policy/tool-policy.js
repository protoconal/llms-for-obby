const { RE2 } = require("re2-wasm");
const { persistedDynamicTargets } = require("./privacy-targets");

const ALL_VAULT_CONTENT = "all_vault_content";
const TOOL_POLICY_VALUES = ["ask", "allow", "deny"];
const MAX_PII_RULES = 100;
const MAX_RULE_PATTERN_LENGTH = 500;
const LEGACY_EMAIL_PATTERN = String.raw`\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b`;

const DEFAULT_PII_RULES = [
  {
    id: "email-address",
    name: "Email address",
    pattern: `(?i)${LEGACY_EMAIL_PATTERN}`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "phone-number",
    name: "North American phone number",
    pattern: String.raw`\b(?:\+?1[ .-]?)?(?:\([0-9]{3}\)|[0-9]{3})[ .-]?[0-9]{3}[ .-]?[0-9]{4}\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "street-address",
    name: "Street address",
    pattern: String.raw`(?i)\b[0-9]{1,6}\s+[a-z0-9.'-]+(?:\s+[a-z0-9.'-]+){0,4}\s+(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct|crescent|cres|way)\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "canadian-postal-code",
    name: "Canadian postal code",
    pattern: String.raw`(?i)\b[ABCEGHJ-NPRSTVXY][0-9][ABCEGHJ-NPRSTV-Z][ -]?[0-9][ABCEGHJ-NPRSTV-Z][0-9]\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "us-ssn",
    name: "US Social Security number",
    pattern: String.raw`\b[0-9]{3}-[0-9]{2}-[0-9]{4}\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "canadian-sin",
    name: "Canadian Social Insurance Number",
    pattern: String.raw`\b[0-9]{3}[ -]?[0-9]{3}[ -]?[0-9]{3}\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "payment-card",
    name: "Payment card number",
    pattern: String.raw`\b(?:[0-9][ -]?){13,19}\b`,
    targets: [ALL_VAULT_CONTENT]
  }
].map(rule => Object.freeze({ ...rule, targets: Object.freeze(rule.targets) }));

function upgradeDefaultPiiRules(rules) {
  if (!Array.isArray(rules)) return rules;
  return rules.map(rule => rule?.id === "email-address" && rule.pattern === LEGACY_EMAIL_PATTERN
    ? { ...rule, pattern: `(?i)${LEGACY_EMAIL_PATTERN}` } : rule);
}

// Tools without a configured policy use the default policy (except ask_user, which defaults to Allow);
// an invalid stored value is treated as Ask.
function getToolPolicy(settings, toolName) {
  const configured = settings && settings.toolPolicies && settings.toolPolicies[toolName];
  if (configured === undefined) {
    if (toolName === "ask_user") return "allow";
    const fallback = settings && settings.defaultToolPolicy;
    return TOOL_POLICY_VALUES.includes(fallback) ? fallback : "ask";
  }
  return TOOL_POLICY_VALUES.includes(configured) ? configured : "ask";
}

async function checkToolCallPolicy(settings, toolName, args, requestPermission) {
  const policy = getToolPolicy(settings, toolName);
  if (policy === "allow") return { allowed: true, policy, reason: "allowed by policy" };
  if (policy === "deny") return { allowed: false, policy, reason: "denied by policy" };
  const allowed = typeof requestPermission === "function" &&
    await requestPermission({ toolName, args }) === true;
  return { allowed, policy, reason: allowed ? "approved by user" : "not approved" };
}

function validatePiiRules(rules, toolNames, { allowEmptyPatterns = false } = {}) {
  if (!Array.isArray(rules) || rules.length > MAX_PII_RULES) {
    throw new Error(`Privacy rules must be an array of at most ${MAX_PII_RULES} entries.`);
  }
  const allowedTargets = new Set([ALL_VAULT_CONTENT, ...toolNames, ...persistedDynamicTargets(rules)]);
  const ids = new Set();
  return rules.map((rule, index) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
      throw new Error(`Privacy rule ${index + 1} must be an object.`);
    }
    const { id, name, pattern, targets } = rule;
    if (typeof id !== "string" || !/^[a-zA-Z0-9._-]{1,100}$/.test(id) || ids.has(id)) {
      throw new Error(`Privacy rule ${index + 1} has an invalid or duplicate ID.`);
    }
    if (typeof name !== "string" || !name.trim() || name.length > 100) {
      throw new Error(`Privacy rule ${index + 1} needs a name of at most 100 characters.`);
    }
    if (typeof pattern !== "string" || pattern.length > MAX_RULE_PATTERN_LENGTH ||
        (!allowEmptyPatterns && !pattern.trim())) {
      throw new Error(`Privacy rule "${name}" needs a pattern of at most ${MAX_RULE_PATTERN_LENGTH} characters.`);
    }
    if (!Array.isArray(targets) || !targets.length ||
        targets.some(target => typeof target !== "string" || !allowedTargets.has(target)) ||
        new Set(targets).size !== targets.length ||
        (targets.includes(ALL_VAULT_CONTENT) && targets.length !== 1)) {
      throw new Error(`Privacy rule "${name}" has invalid tool targets.`);
    }
    if (pattern.trim()) {
      try { new RE2(pattern, "u"); }
      catch (error) { throw new Error(`Privacy rule "${name}" has an invalid RE2 pattern: ${error.message}`, { cause: error }); }
    }
    ids.add(id);
    return { id, name: name.trim(), pattern, targets: [...targets] };
  });
}

const MAX_SHOWN_MATCHES = 5;
const MAX_MATCH_DISPLAY_LENGTH = 120;
const MAX_CONTEXT_DISPLAY_LENGTH = 160;
const CONTEXT_RADIUS = 80;
const MAX_JSON_SCAN_DEPTH = 4;
const JSON_STRING_TOKEN = /"(?:\\.|[^"\\])*"/g;

// Distinct matches of a global RE2 regex in `text`; zero-length matches are skipped.
function collectMatches(regex, text, sources = []) {
  const found = [];
  let codePointIndex = 0;
  let utf16Index = 0;
  regex.lastIndex = 0;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    if (match[0].length === 0) { regex.lastIndex++; continue; }
    while (codePointIndex < match.index && utf16Index < text.length) {
      utf16Index += text.codePointAt(utf16Index) > 0xffff ? 2 : 1;
      codePointIndex++;
    }
    const index = utf16Index;
    const source = sources.find(item => index >= item.start && index + match[0].length <= item.end);
    found.push({ text: match[0], context: displayContext(text, index, match[0]), path: source?.path });
  }
  return found;
}

// File provenance is local metadata, never part of a provider request.
function annotateFileSources(message, sources) {
  Object.defineProperty(message, "piiFileSources", { value: sources });
  return message;
}

function isJsonContainer(text) {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    // Non-JSON text is scanned as-is.
    return false;
  }
}

function spanSources(sources, start, end, decodedLength) {
  if (!sources.length) return [];
  const containing = sources.find(source => source.start <= start && source.end >= end);
  return containing ? [{ path: containing.path, start: 0, end: decodedLength }] : [];
}

// Unpacks JSON-encoded payloads so escape sequences like \n don't break regex boundaries such as \b.
function extractTextSegments(text, sources = [], depth = 0) {
  if (typeof text !== "string" || !text) return [];
  if (depth < MAX_JSON_SCAN_DEPTH && isJsonContainer(text)) {
    const segments = [];
    let cursor = 0;
    JSON_STRING_TOKEN.lastIndex = 0;
    for (let match = JSON_STRING_TOKEN.exec(text); match; match = JSON_STRING_TOKEN.exec(text)) {
      if (match.index > cursor) {
        const gap = text.slice(cursor, match.index);
        if (/[0-9A-Za-z]/.test(gap)) {
          segments.push({ text: gap, sources: spanSources(sources, cursor, match.index, gap.length) });
        }
      }
      const innerStart = match.index + 1;
      const innerEnd = match.index + match[0].length - 1;
      const decoded = JSON.parse(match[0]);
      const tokenSources = spanSources(sources, innerStart, innerEnd, decoded.length);
      segments.push(...extractTextSegments(decoded, tokenSources, depth + 1));
      cursor = match.index + match[0].length;
    }
    if (cursor < text.length) {
      const gap = text.slice(cursor);
      if (/[0-9A-Za-z]/.test(gap)) {
        segments.push({ text: gap, sources: spanSources(sources, cursor, text.length, gap.length) });
      }
    }
    return segments;
  }
  if (depth < MAX_JSON_SCAN_DEPTH && !sources.length && text.startsWith("[UNTRUSTED MCP TOOL RESULT:")) {
    const newline = text.indexOf("\n");
    if (newline > 0) {
      const body = text.slice(newline + 1);
      if (isJsonContainer(body)) {
        return [
          { text: text.slice(0, newline), sources: [] },
          ...extractTextSegments(body, [], depth + 1)
        ];
      }
    }
  }
  return [{ text, sources }];
}

function extractMessageSegments(value, rootMessage = null, seen = new WeakSet()) {
  if (typeof value === "string") return extractTextSegments(value);
  if (typeof value === "number" || typeof value === "boolean") return [{ text: String(value), sources: [] }];
  if (!value || typeof value !== "object") return [];
  if (seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) {
    return value.flatMap(item => extractMessageSegments(item, null, seen));
  }
  const segments = [];
  for (const [key, child] of Object.entries(value)) {
    segments.push(...extractTextSegments(key));
    if (rootMessage === value && key === "content" && typeof child === "string") {
      segments.push(...extractTextSegments(child, Array.isArray(value.piiFileSources) ? value.piiFileSources : []));
    } else {
      segments.push(...extractMessageSegments(child, null, seen));
    }
  }
  return segments;
}

function displayMatch(text) {
  return text.length > MAX_MATCH_DISPLAY_LENGTH ? text.slice(0, MAX_MATCH_DISPLAY_LENGTH) + "…" : text;
}

function displayContext(text, index, matchedText) {
  const matchLength = matchedText.length;
  const matchStart = Math.max(0, Math.min(index, text.length));
  const start = Math.max(0, matchStart - CONTEXT_RADIUS);
  const end = Math.min(text.length, matchStart + matchLength + CONTEXT_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  const context = text.slice(start, end);
  return (prefix + context + suffix).length > MAX_CONTEXT_DISPLAY_LENGTH
    ? (prefix + context + suffix).slice(0, MAX_CONTEXT_DISPLAY_LENGTH - 1) + "…"
    : prefix + context + suffix;
}

// Each finding names a rule that matched a message and carries the matched text (shown only in the approval
// prompt, so callers must not log or persist it).
function findSensitiveContent(messages, rules, approved = new WeakMap(), silenced = new Map()) {
  const findings = [];
  const compiledRules = rules.filter(rule => rule.pattern.trim()).map(rule => ({
    rule, regex: new RE2(rule.pattern, "gu")
  }));
  for (const message of messages) {
    const approvedRules = approved.get(message) || new Set();
    const globalSegments = extractMessageSegments(message, message);
    const segments = [];
    if (message && typeof message.piiToolName === "string" && typeof message.content === "string") {
      for (const segment of extractTextSegments(message.content, message.piiFileSources || [])) {
        segments.push({ toolName: message.piiToolName, ...segment });
      }
    }
    if (Array.isArray(message && message.tool_calls)) {
      for (const call of message.tool_calls) {
        const toolName = call && call.function && call.function.name;
        if (typeof toolName !== "string") continue;
        const args = call.function.arguments;
        const argSegments = typeof args === "string" ? extractTextSegments(args) : extractMessageSegments(args ?? {});
        for (const segment of argSegments) {
          segments.push({ toolName, ...segment });
        }
      }
    }
    for (const { rule, regex } of compiledRules) {
      if (approvedRules.has(rule.id)) continue;
      const global = rule.targets.includes(ALL_VAULT_CONTENT);
      const matches = global
        ? globalSegments.flatMap(segment => collectMatches(regex, segment.text, segment.sources))
        : segments.filter(segment => rule.targets.includes(segment.toolName))
          .flatMap(segment => collectMatches(regex, segment.text, segment.sources));
      const unsilenced = matches.filter(match => !match.path || !silenced.get(match.path)?.has(rule.id));
      if (unsilenced.length) {
        const distinct = new Map();
        for (const match of unsilenced) {
          if (!distinct.has(match.text)) {
            distinct.set(match.text, match);
          }
        }
        const entries = [...distinct.values()];
        findings.push({
          message, ruleId: rule.id, name: rule.name, targets: rule.targets,
          matches: entries.slice(0, MAX_SHOWN_MATCHES).map(match => displayMatch(match.text)),
          contexts: entries.slice(0, MAX_SHOWN_MATCHES).map(match => match.context),
          paths: [...new Set(unsilenced.map(match => match.path).filter(Boolean))],
          moreMatches: entries.length > MAX_SHOWN_MATCHES
        });
      }
    }
  }
  return findings;
}

function redactString(text, activeRules, sources = [], silenced = new Map(), onlyFileRules = null, redactedPaths = null) {
  if (typeof text !== "string" || !text || !activeRules.length) return { text, changed: false };
  const spans = [];
  for (const { rule, regex } of activeRules) {
    let codePointIndex = 0;
    let utf16Index = 0;
    regex.lastIndex = 0;
    for (let match = regex.exec(text); match; match = regex.exec(text)) {
      if (match[0].length === 0) { regex.lastIndex++; continue; }
      while (codePointIndex < match.index && utf16Index < text.length) {
        utf16Index += text.codePointAt(utf16Index) > 0xffff ? 2 : 1;
        codePointIndex++;
      }
      const start = utf16Index;
      const end = start + match[0].length;
      const source = sources.find(item => start >= item.start && end <= item.end);
      if (onlyFileRules && (!source?.path || !onlyFileRules.get(source.path)?.has(rule.id))) continue;
      if (source?.path && silenced.get(source.path)?.has(rule.id)) continue;
      spans.push({ start, end, replacement: `[REDACTED: ${rule.name}]`, path: source?.path });
    }
  }
  if (!spans.length) return { text, changed: false };
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let output = "";
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (redactedPaths && span.path) redactedPaths.add(span.path);
    output += text.slice(cursor, span.start) + span.replacement;
    cursor = span.end;
  }
  output += text.slice(cursor);
  return { text: output, changed: true };
}

function redactTextValue(text, activeRules, sources = [], silenced = new Map(), depth = 0, onlyFileRules = null, redactedPaths = null) {
  if (typeof text !== "string" || !text || !activeRules.length) return { text, changed: false };
  if (depth < MAX_JSON_SCAN_DEPTH && isJsonContainer(text)) {
    let output = "";
    let cursor = 0;
    let changed = false;
    JSON_STRING_TOKEN.lastIndex = 0;
    for (let match = JSON_STRING_TOKEN.exec(text); match; match = JSON_STRING_TOKEN.exec(text)) {
      output += text.slice(cursor, match.index);
      const innerStart = match.index + 1;
      const innerEnd = match.index + match[0].length - 1;
      const decoded = JSON.parse(match[0]);
      const tokenSources = spanSources(sources, innerStart, innerEnd, decoded.length);
      const redacted = redactTextValue(decoded, activeRules, tokenSources, silenced, depth + 1, onlyFileRules, redactedPaths);
      if (redacted.changed) {
        output += JSON.stringify(redacted.text);
        changed = true;
      } else {
        output += match[0];
      }
      cursor = match.index + match[0].length;
    }
    output += text.slice(cursor);
    return { text: changed ? output : text, changed };
  }
  if (depth < MAX_JSON_SCAN_DEPTH && !sources.length && text.startsWith("[UNTRUSTED MCP TOOL RESULT:")) {
    const newline = text.indexOf("\n");
    if (newline > 0) {
      const body = text.slice(newline + 1);
      if (isJsonContainer(body)) {
        const header = redactString(text.slice(0, newline), activeRules, [], silenced, onlyFileRules, redactedPaths);
        const redactedBody = redactTextValue(body, activeRules, [], silenced, depth + 1, onlyFileRules, redactedPaths);
        if (header.changed || redactedBody.changed) {
          return { text: `${header.text}\n${redactedBody.text}`, changed: true };
        }
        return { text, changed: false };
      }
    }
  }
  return redactString(text, activeRules, sources, silenced, onlyFileRules, redactedPaths);
}

function redactValue(value, activeRules, rootMessage = null, silenced = new Map(), onlyFileRules = null, redactedPaths = null) {
  if (typeof value === "string") return redactTextValue(value, activeRules, [], silenced, 0, onlyFileRules, redactedPaths);
  if (!value || typeof value !== "object") return { value, changed: false };
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const redacted = redactValue(item, activeRules, null, silenced, onlyFileRules, redactedPaths);
      if (redacted.changed) changed = true;
      return redacted.changed ? (typeof item === "string" ? redacted.text : redacted.value) : item;
    });
    return { value: changed ? next : value, changed };
  }
  let changed = false;
  const next = {};
  for (const [key, child] of Object.entries(value)) {
    if (rootMessage === value && key === "content" && typeof child === "string") {
      const redacted = redactTextValue(child, activeRules,
        Array.isArray(value.piiFileSources) ? value.piiFileSources : [], silenced, 0, onlyFileRules, redactedPaths);
      next[key] = redacted.text;
      if (redacted.changed) changed = true;
    } else {
      const redacted = redactValue(child, activeRules, null, silenced, onlyFileRules, redactedPaths);
      next[key] = redacted.changed ? (typeof child === "string" ? redacted.text : redacted.value) : child;
      if (redacted.changed) changed = true;
    }
  }
  return { value: changed ? next : value, changed };
}

function redactSensitiveContent(messages, rules, approved = new WeakMap(), silenced = new Map(), onlyFileRules = null) {
  const compiledRules = rules.filter(rule => rule.pattern.trim()).map(rule => ({
    rule, regex: new RE2(rule.pattern, "gu")
  }));
  return messages.map(message => {
    const approvedRules = approved.get(message) || new Set();
    const active = compiledRules.filter(({ rule }) => !approvedRules.has(rule.id));
    if (!active.length) return message;
    const globalRules = active.filter(({ rule }) => rule.targets.includes(ALL_VAULT_CONTENT));
    const targetedRules = active.filter(({ rule }) => !rule.targets.includes(ALL_VAULT_CONTENT));
    if (typeof message === "string") {
      return redactTextValue(message, globalRules, [], silenced, 0, onlyFileRules).text;
    }
    if (!message || typeof message !== "object") return message;
    const redactedPaths = new Set(message.piiRedactedPaths || []);
    let current = message;
    let changed = false;
    if (globalRules.length) {
      const redacted = redactValue(current, globalRules, current, silenced, onlyFileRules, redactedPaths);
      if (redacted.changed) { current = redacted.value; changed = true; }
    }
    if (targetedRules.length) {
      if (typeof message.piiToolName === "string" && typeof current.content === "string") {
        const toolRules = targetedRules.filter(({ rule }) => rule.targets.includes(message.piiToolName));
        if (toolRules.length) {
          const redacted = redactTextValue(current.content, toolRules,
            Array.isArray(message.piiFileSources) ? message.piiFileSources : [], silenced, 0, onlyFileRules, redactedPaths);
          if (redacted.changed) {
            current = { ...current, content: redacted.text };
            changed = true;
          }
        }
      }
      if (Array.isArray(current.tool_calls)) {
        let callsChanged = false;
        const nextCalls = current.tool_calls.map(call => {
          const toolName = call?.function?.name;
          if (typeof toolName !== "string") return call;
          const toolRules = targetedRules.filter(({ rule }) => rule.targets.includes(toolName));
          if (!toolRules.length) return call;
          const args = call.function.arguments;
          const redacted = typeof args === "string"
            ? redactTextValue(args, toolRules, [], silenced, 0, onlyFileRules, redactedPaths)
            : redactValue(args, toolRules, null, silenced, onlyFileRules, redactedPaths);
          if (!redacted.changed) return call;
          callsChanged = true;
          return { ...call, function: { ...call.function, arguments: typeof args === "string" ? redacted.text : redacted.value } };
        });
        if (callsChanged) {
          current = { ...current, tool_calls: nextCalls };
          changed = true;
        }
      }
    }
    if (!changed) return message;
    if (typeof message.piiToolName === "string") {
      Object.defineProperty(current, "piiToolName", { value: message.piiToolName });
    }
    if (Array.isArray(message.piiFileSources)) {
      annotateFileSources(current, message.piiFileSources);
    }
    if (redactedPaths.size) {
      Object.defineProperty(current, "piiRedactedPaths", { value: redactedPaths });
    }
    return current;
  });
}

function summarizeSensitiveContent(findings) {
  const summary = new Map();
  for (const finding of findings) {
    if (!summary.has(finding.ruleId)) {
      summary.set(finding.ruleId, { ruleId: finding.ruleId, name: finding.name, count: 0, matches: [], contexts: [], paths: [], moreMatches: false });
    }
    const entry = summary.get(finding.ruleId);
    entry.count++;
    for (const path of finding.paths || []) if (!entry.paths.includes(path)) entry.paths.push(path);
    for (const [index, match] of (finding.matches || []).entries()) {
      if (entry.matches.includes(match)) continue;
      if (entry.matches.length < MAX_SHOWN_MATCHES) {
        entry.matches.push(match);
        entry.contexts.push(finding.contexts?.[index] || "");
      }
      else entry.moreMatches = true;
    }
    if (finding.moreMatches) entry.moreMatches = true;
  }
  return [...summary.values()];
}

// Inverts a summary for display: each matched text with the names of the rules it breaks and nearby context.
function groupMatchesByText(summary) {
  const groups = new Map();
  for (const rule of summary) {
    for (let i = 0; i < (rule.matches || []).length; i++) {
      const text = rule.matches[i];
      if (!groups.has(text)) groups.set(text, { rules: [], contexts: [] });
      const group = groups.get(text);
      if (!group.rules.includes(rule.name)) group.rules.push(rule.name);
      const context = rule.contexts?.[i];
      if (context && !group.contexts.includes(context)) group.contexts.push(context);
    }
  }
  return [...groups].map(([text, value]) => ({ text, rules: value.rules, contexts: value.contexts }));
}

function exportPiiRules(rules, toolNames) {
  const validated = validatePiiRules(rules, toolNames);
  return JSON.stringify({ version: 1, rules: validated }, null, 2) + "\n";
}

function importPiiRules(serialized, currentRules, toolNames) {
  let imported;
  try { imported = JSON.parse(serialized); }
  catch (error) { throw new Error(`Could not parse privacy rules JSON: ${error.message}`, { cause: error }); }
  if (!imported || imported.version !== 1 || !Array.isArray(imported.rules)) {
    throw new Error("Unsupported privacy rules file; expected version 1 with a rules array.");
  }
  const rules = validatePiiRules(imported.rules, toolNames);
  const merged = new Map(validatePiiRules(currentRules, toolNames, { allowEmptyPatterns: true }).map(rule => [rule.id, rule]));
  for (const rule of rules) merged.set(rule.id, rule);
  return validatePiiRules([...merged.values()], toolNames, { allowEmptyPatterns: true });
}

module.exports = {
  ALL_VAULT_CONTENT,
  annotateFileSources,
  DEFAULT_PII_RULES,
  TOOL_POLICY_VALUES,
  checkToolCallPolicy,
  exportPiiRules,
  findSensitiveContent,
  getToolPolicy,
  importPiiRules,
  redactSensitiveContent,
  summarizeSensitiveContent,
  groupMatchesByText,
  upgradeDefaultPiiRules,
  validatePiiRules
};
