const { compiledRe2 } = require("../shared/re2-cache");
const { RE2 } = require("re2-wasm");
const { ALL_VAULT_CONTENT } = require("./pii-rules");
const { MCP_RESULT_PREFIX } = require("../mcp/chat-tools");

const MAX_SHOWN_MATCHES = 5;
const MAX_MATCH_DISPLAY_LENGTH = 120;
const MAX_CONTEXT_DISPLAY_LENGTH = 160;
const CONTEXT_RADIUS = 80;
const MAX_JSON_SCAN_DEPTH = 4;
const JSON_STRING_TOKEN = new RE2('^"(?:\\\\.|[^"\\\\])*"', "u");
const JSON_TOKEN_WINDOW = 1024;

function* jsonStringSpans(text) {
  // RE2 cannot represent unpaired surrogates, but replacement preserves UTF-16 offsets.
  const safeText = text.toWellFormed();
  let offset = 0;
  while ((offset = safeText.indexOf('"', offset)) !== -1) {
    const start = offset;
    let size = JSON_TOKEN_WINDOW;
    let match;
    while (!match) {
      let end = Math.min(start + size, safeText.length);
      if (end < safeText.length && safeText.codePointAt(end - 1) > 0xffff) end++;
      match = JSON_STRING_TOKEN.exec(safeText.slice(start, end));
      if (!match && end === safeText.length) throw new Error("Unable to scan a JSON string token.");
      size *= 2;
    }
    offset = start + match[0].length;
    yield { text: text.slice(start, offset), start, end: offset };
  }
}

// Distinct matches of a global RE2 regex in `text`; zero-length matches are skipped.
// Yields every non-empty match with UTF-16 start and end offsets (match.index counts code points).
function* matchSpans(regex, text) {
  let codePointIndex = 0;
  let utf16Index = 0;
  regex.lastIndex = 0;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    if (match[0].length === 0) { regex.lastIndex++; continue; }
    while (codePointIndex < match.index && utf16Index < text.length) {
      utf16Index += text.codePointAt(utf16Index) > 0xffff ? 2 : 1;
      codePointIndex++;
    }
    yield { text: match[0], start: utf16Index, end: utf16Index + match[0].length };
  }
}

// Distinct matches of a global RE2 regex in `text`; zero-length matches are skipped.
function collectMatches(regex, text, sources = []) {
  const found = [];
  for (const span of matchSpans(regex, text)) {
    const source = sources.find(item => span.start >= item.start && span.end <= item.end);
    found.push({ text: span.text, context: displayContext(text, span.start, span.text), path: source?.path });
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

// Unpacks JSON-encoded payloads and MCP result envelopes once for scanning or redaction.
function walkTextValue(text, options, transformSegment) {
  const { sources = [], depth = 0, transformGap = null, transformPrefix = null } = options;
  if (typeof text !== "string" || !text) return { text, changed: false, segments: [] };
  if (depth >= MAX_JSON_SCAN_DEPTH && (isJsonContainer(text) || text.startsWith(MCP_RESULT_PREFIX) ||
      /\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/.test(text))) {
    const placeholder = "[PII_SCAN_DEPTH_LIMIT]";
    return {
      text: placeholder,
      changed: true,
      depthExceeded: true,
      segments: [{ text: placeholder, sources: spanSources(sources, 0, text.length, placeholder.length) }]
    };
  }
  if (depth < MAX_JSON_SCAN_DEPTH && isJsonContainer(text)) {
    let output = "";
    let cursor = 0;
    let changed = false;
    let depthExceeded = false;
    let segments = [];
    for (const token of jsonStringSpans(text)) {
      if (token.start > cursor) {
        const gap = text.slice(cursor, token.start);
        if (transformGap) {
          const gapSources = spanSources(sources, cursor, token.start, gap.length);
          const transformedGap = transformGap(gap, gapSources);
          segments.push(...(transformedGap.segments || []));
          output += transformedGap.text;
          changed ||= transformedGap.changed;
        } else {
          output += gap;
        }
      }
      const innerStart = token.start + 1;
      const innerEnd = token.end - 1;
      const decoded = JSON.parse(token.text);
      const tokenSources = spanSources(sources, innerStart, innerEnd, decoded.length);
      const nested = walkTextValue(decoded, { ...options, sources: tokenSources, depth: depth + 1 }, transformSegment);
      segments.push(...nested.segments);
      if (nested.depthExceeded) depthExceeded = true;
      if (nested.changed) {
        output += JSON.stringify(nested.text);
        changed = true;
      } else {
        output += token.text;
      }
      cursor = token.end;
    }
    if (cursor < text.length) {
      const gap = text.slice(cursor);
      if (transformGap) {
        const gapSources = spanSources(sources, cursor, text.length, gap.length);
        const transformedGap = transformGap(gap, gapSources);
        segments.push(...(transformedGap.segments || []));
        output += transformedGap.text;
        changed ||= transformedGap.changed;
      } else {
        output += gap;
      }
    }
    return { text: changed ? output : text, changed, depthExceeded, segments };
  }
  if (depth < MAX_JSON_SCAN_DEPTH && !sources.length && text.startsWith(MCP_RESULT_PREFIX)) {
    const newline = text.indexOf("\n");
    if (newline > 0) {
      const body = text.slice(newline + 1);
      if (isJsonContainer(body)) {
        const headerText = text.slice(0, newline);
        const header = transformPrefix
          ? transformPrefix(headerText)
          : transformSegment(headerText, []);
        const nested = walkTextValue(body, { ...options, sources: [], depth: depth + 1 }, transformSegment);
        return {
          text: `${header.text}\n${nested.text}`,
          changed: header.changed || nested.changed,
          depthExceeded: !!nested.depthExceeded,
          segments: [...header.segments, ...nested.segments]
        };
      }
    }
  }
  const transformed = transformSegment(text, sources);
  return { text: transformed.text, changed: transformed.changed, segments: transformed.segments || [] };
}

// Unpacks JSON-encoded payloads so escape sequences like \n don't break regex boundaries such as \b.
function extractTextSegmentsResult(text, options = {}) {
  const { sources = [], depth = 0 } = options;
  const scan = (segment, segmentSources) => ({
    text: segment,
    changed: false,
    segments: [{ text: segment, sources: segmentSources }]
  });
  const scanGap = (gap, gapSources) => /[0-9A-Za-z]/.test(gap)
    ? scan(gap, gapSources)
    : { text: gap, changed: false, segments: [] };
  const walked = walkTextValue(text, { sources, depth, transformGap: scanGap }, scan);
  return { segments: walked.segments, depthExceeded: !!walked.depthExceeded };
}

function extractTextSegments(text, options = {}) {
  return extractTextSegmentsResult(text, options).segments;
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
      segments.push(...extractTextSegments(child, {
        sources: Array.isArray(value.piiFileSources) ? value.piiFileSources : []
      }));
    } else {
      segments.push(...extractMessageSegments(child, null, seen));
    }
  }
  return segments;
}

function messageExceedsScanDepth(value, rootMessage = null, seen = new WeakSet()) {
  if (typeof value === "string") return extractTextSegmentsResult(value).depthExceeded;
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some(item => messageExceedsScanDepth(item, null, seen));
  for (const [key, child] of Object.entries(value)) {
    if (extractTextSegmentsResult(key).depthExceeded) return true;
    if (rootMessage === value && key === "content" && typeof child === "string") {
      if (extractTextSegmentsResult(child, {
        sources: Array.isArray(value.piiFileSources) ? value.piiFileSources : []
      }).depthExceeded) return true;
    } else if (messageExceedsScanDepth(child, null, seen)) {
      return true;
    }
  }
  return false;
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

function compileRules(rules) {
  return rules.filter(rule => rule.pattern.trim()).map(rule => ({
    rule, regex: compiledRe2(rule.pattern)
  }));
}

// Each finding names a rule that matched a message and carries the matched text (shown only in the approval
// prompt, so callers must not log or persist it).
// `clean`, when given, is a WeakSet of messages already known to match none of `rules`: they are skipped, and
// messages found to match nothing (before approvals and silencing) are added. Only reuse it with the same rules.
function findSensitiveContent(messages, rules, approved = new WeakMap(), silenced = new Map(), clean = null) {
  const findings = [];
  const compiledRules = compileRules(rules);
  for (const message of messages) {
    if (clean?.has(message)) continue;
    if (messageExceedsScanDepth(message, message)) {
      findings.push({
        message,
        ruleId: "__pii_scan_depth_limit",
        name: "PII scan depth limit exceeded",
        targets: [ALL_VAULT_CONTENT],
        matches: ["[nested content not safely scanned]"],
        contexts: ["Nested JSON exceeded the privacy scan depth and was blocked fail closed."],
        paths: [],
        moreMatches: false
      });
    }
    let matchedOrSkipped = false;
    const approvedRules = approved.get(message) || new Set();
    const globalSegments = extractMessageSegments(message, message);
    const segments = [];
    if (message && typeof message.piiToolName === "string" && typeof message.content === "string") {
      for (const segment of extractTextSegments(message.content, {
        sources: message.piiFileSources || []
      })) {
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
      if (approvedRules.has(rule.id)) { matchedOrSkipped = true; continue; }
      const global = rule.targets.includes(ALL_VAULT_CONTENT);
      const matches = global
        ? globalSegments.flatMap(segment => collectMatches(regex, segment.text, segment.sources))
        : segments.filter(segment => rule.targets.includes(segment.toolName))
          .flatMap(segment => collectMatches(regex, segment.text, segment.sources));
      if (matches.length) matchedOrSkipped = true;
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
    if (clean && !matchedOrSkipped && message && typeof message === "object") clean.add(message);
  }
  return findings;
}

// A redaction context holds what is shared by every value of one message:
//   activeRules    compiled { rule, regex } pairs to apply
//   silenced       path -> rule IDs silenced for that file
//   onlyFileRules  when set, path -> rule IDs: only matches attributed to these files and rules are redacted
//   redactedPaths  when set, collects the paths of files whose text was redacted
function redactString(text, context, sources = []) {
  const { activeRules, silenced = new Map(), onlyFileRules = null, redactedPaths = null } = context;
  if (typeof text !== "string" || !text || !activeRules.length) return { text, changed: false };
  const spans = [];
  for (const { rule, regex } of activeRules) {
    for (const span of matchSpans(regex, text)) {
      const { start, end } = span;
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

function redactTextValue(text, context, sources = []) {
  if (typeof text !== "string" || !text || !context.activeRules.length) return { text, changed: false };
  const transformGap = (gap, gapSources) => redactString(gap, context, gapSources);
  return walkTextValue(text, { sources, transformGap, transformPrefix: header => redactString(header, context) },
    (segment, segmentSources) => redactString(segment, context, segmentSources));
}

// Strings yield { text, changed }; other values { value, changed }. Only `rootMessage.content` carries file sources.
function redactValue(value, context, rootMessage = null) {
  if (typeof value === "string") return redactTextValue(value, context);
  if (typeof value === "number" || typeof value === "boolean") {
    const redacted = redactString(String(value), context);
    return { value: redacted.changed ? redacted.text : value, changed: redacted.changed };
  }
  if (!value || typeof value !== "object") return { value, changed: false };
  const redactedChild = child => {
    const redacted = redactValue(child, context);
    return redacted.changed ? (typeof child === "string" ? redacted.text : redacted.value) : child;
  };
  if (Array.isArray(value)) {
    const next = value.map(redactedChild);
    const changed = next.some((item, index) => item !== value[index]);
    return { value: changed ? next : value, changed };
  }
  let changed = false;
  const next = {};
  for (const [key, child] of Object.entries(value)) {
    const redactedKey = redactTextValue(key, context).text;
    next[redactedKey] = rootMessage === value && key === "content" && typeof child === "string"
      ? redactTextValue(child, context, Array.isArray(value.piiFileSources) ? value.piiFileSources : []).text
      : redactedChild(child);
    if (redactedKey !== key || next[redactedKey] !== child) changed = true;
  }
  return { value: changed ? next : value, changed };
}

function redactSensitiveContent(messages, rules, approved = new WeakMap(), silenced = new Map(), onlyFileRules = null) {
  const compiledRules = compileRules(rules);
  return messages.map(message => {
    const approvedRules = approved.get(message) || new Set();
    const active = compiledRules.filter(({ rule }) => !approvedRules.has(rule.id));
    if (!active.length) return message;
    const globalRules = active.filter(({ rule }) => rule.targets.includes(ALL_VAULT_CONTENT));
    const targetedRules = active.filter(({ rule }) => !rule.targets.includes(ALL_VAULT_CONTENT));
    if (typeof message === "string") {
      return redactTextValue(message, { activeRules: globalRules, silenced, onlyFileRules }).text;
    }
    if (!message || typeof message !== "object") return message;
    const redactedPaths = new Set(message.piiRedactedPaths || []);
    const context = activeRules => ({ activeRules, silenced, onlyFileRules, redactedPaths });
    const rulesFor = toolName => targetedRules.filter(({ rule }) => rule.targets.includes(toolName));
    let current = message;
    if (globalRules.length) {
      current = redactValue(current, context(globalRules), current).value;
    }
    if (targetedRules.length) {
      const toolRules = typeof message.piiToolName === "string" ? rulesFor(message.piiToolName) : [];
      if (toolRules.length && typeof current.content === "string") {
        const redacted = redactTextValue(current.content, context(toolRules),
          Array.isArray(message.piiFileSources) ? message.piiFileSources : []);
        if (redacted.changed) current = { ...current, content: redacted.text };
      }
      if (Array.isArray(current.tool_calls)) {
        const nextCalls = current.tool_calls.map(call => {
          const toolName = call?.function?.name;
          const callRules = typeof toolName === "string" ? rulesFor(toolName) : [];
          if (!callRules.length) return call;
          const args = call.function.arguments;
          const redacted = redactValue(args, context(callRules));
          if (!redacted.changed) return call;
          return { ...call, function: { ...call.function, arguments: typeof args === "string" ? redacted.text : redacted.value } };
        });
        if (nextCalls.some((call, index) => call !== current.tool_calls[index])) current = { ...current, tool_calls: nextCalls };
      }
    }
    if (current === message) return message;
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

module.exports = {
  annotateFileSources, findSensitiveContent, redactSensitiveContent,
  summarizeSensitiveContent, groupMatchesByText
};
