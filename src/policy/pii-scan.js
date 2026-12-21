const { compiledRe2 } = require("./re2-cache");
const { ALL_VAULT_CONTENT } = require("./pii-rules");
const { MCP_RESULT_PREFIX } = require("../mcp/chat-tools");

const MAX_SHOWN_MATCHES = 5;
const MAX_MATCH_DISPLAY_LENGTH = 120;
const MAX_CONTEXT_DISPLAY_LENGTH = 160;
const CONTEXT_RADIUS = 80;
const MAX_JSON_SCAN_DEPTH = 4;
const JSON_STRING_TOKEN = /"(?:\\.|[^"\\])*"/g;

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
  if (depth < MAX_JSON_SCAN_DEPTH && isJsonContainer(text)) {
    let output = "";
    let cursor = 0;
    let changed = false;
    let segments = [];
    JSON_STRING_TOKEN.lastIndex = 0;
    for (let match = JSON_STRING_TOKEN.exec(text); match; match = JSON_STRING_TOKEN.exec(text)) {
      if (match.index > cursor) {
        const gap = text.slice(cursor, match.index);
        if (transformGap) {
          const gapSources = spanSources(sources, cursor, match.index, gap.length);
          segments.push(...transformGap(gap, gapSources).segments);
        }
        output += gap;
      }
      const innerStart = match.index + 1;
      const innerEnd = match.index + match[0].length - 1;
      const decoded = JSON.parse(match[0]);
      const tokenSources = spanSources(sources, innerStart, innerEnd, decoded.length);
      const nested = walkTextValue(decoded, { ...options, sources: tokenSources, depth: depth + 1 }, transformSegment);
      segments.push(...nested.segments);
      if (nested.changed) {
        output += JSON.stringify(nested.text);
        changed = true;
      } else {
        output += match[0];
      }
      cursor = match.index + match[0].length;
    }
    if (cursor < text.length) {
      const gap = text.slice(cursor);
      if (transformGap) {
        const gapSources = spanSources(sources, cursor, text.length, gap.length);
        segments.push(...transformGap(gap, gapSources).segments);
      }
      output += gap;
    }
    return { text: changed ? output : text, changed, segments };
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
          segments: [...header.segments, ...nested.segments]
        };
      }
    }
  }
  const transformed = transformSegment(text, sources);
  return { text: transformed.text, changed: transformed.changed, segments: transformed.segments || [] };
}

// Unpacks JSON-encoded payloads so escape sequences like \n don't break regex boundaries such as \b.
function extractTextSegments(text, options = {}) {
  const { sources = [], depth = 0 } = options;
  const scan = (segment, segmentSources) => ({
    text: segment,
    changed: false,
    segments: [{ text: segment, sources: segmentSources }]
  });
  const scanGap = (gap, gapSources) => /[0-9A-Za-z]/.test(gap)
    ? scan(gap, gapSources)
    : { text: gap, changed: false, segments: [] };
  return walkTextValue(text, { sources, depth, transformGap: scanGap }, scan).segments;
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
function findSensitiveContent(messages, rules, approved = new WeakMap(), silenced = new Map()) {
  const findings = [];
  const compiledRules = compileRules(rules);
  for (const message of messages) {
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

function redactString(text, options) {
  const {
    activeRules,
    sources = [],
    silenced = new Map(),
    onlyFileRules = null,
    redactedPaths = null
  } = options;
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

function redactTextValue(text, options) {
  const {
    activeRules,
    sources = [],
    silenced = new Map(),
    depth = 0,
    onlyFileRules = null,
    redactedPaths = null
  } = options;
  if (typeof text !== "string" || !text || !activeRules.length) return { text, changed: false };
  const transformSegment = (segment, segmentSources) => redactString(segment, {
    activeRules,
    sources: segmentSources,
    silenced,
    onlyFileRules,
    redactedPaths
  });
  const transformPrefix = header => redactString(header, {
    activeRules,
    sources: [],
    silenced,
    onlyFileRules,
    redactedPaths
  });
  return walkTextValue(text, { sources, depth, transformPrefix }, transformSegment);
}

function redactValue(value, options) {
  const {
    activeRules,
    rootMessage = null,
    silenced = new Map(),
    onlyFileRules = null,
    redactedPaths = null
  } = options;
  if (typeof value === "string") return redactTextValue(value, {
    activeRules,
    sources: [],
    silenced,
    depth: 0,
    onlyFileRules,
    redactedPaths
  });
  if (!value || typeof value !== "object") return { value, changed: false };
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const redacted = redactValue(item, {
        activeRules,
        rootMessage: null,
        silenced,
        onlyFileRules,
        redactedPaths
      });
      if (redacted.changed) changed = true;
      return redacted.changed ? (typeof item === "string" ? redacted.text : redacted.value) : item;
    });
    return { value: changed ? next : value, changed };
  }
  let changed = false;
  const next = {};
  for (const [key, child] of Object.entries(value)) {
    if (rootMessage === value && key === "content" && typeof child === "string") {
      const redacted = redactTextValue(child, {
        activeRules,
        sources: Array.isArray(value.piiFileSources) ? value.piiFileSources : [],
        silenced,
        depth: 0,
        onlyFileRules,
        redactedPaths
      });
      next[key] = redacted.text;
      if (redacted.changed) changed = true;
    } else {
      const redacted = redactValue(child, {
        activeRules,
        rootMessage: null,
        silenced,
        onlyFileRules,
        redactedPaths
      });
      next[key] = redacted.changed ? (typeof child === "string" ? redacted.text : redacted.value) : child;
      if (redacted.changed) changed = true;
    }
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
      return redactTextValue(message, {
        activeRules: globalRules,
        sources: [],
        silenced,
        depth: 0,
        onlyFileRules
      }).text;
    }
    if (!message || typeof message !== "object") return message;
    const redactedPaths = new Set(message.piiRedactedPaths || []);
    let current = message;
    let changed = false;
    if (globalRules.length) {
      const redacted = redactValue(current, {
        activeRules: globalRules,
        rootMessage: current,
        silenced,
        onlyFileRules,
        redactedPaths
      });
      if (redacted.changed) { current = redacted.value; changed = true; }
    }
    if (targetedRules.length) {
      if (typeof message.piiToolName === "string" && typeof current.content === "string") {
        const toolRules = targetedRules.filter(({ rule }) => rule.targets.includes(message.piiToolName));
        if (toolRules.length) {
          const redacted = redactTextValue(current.content, {
            activeRules: toolRules,
            sources: Array.isArray(message.piiFileSources) ? message.piiFileSources : [],
            silenced,
            depth: 0,
            onlyFileRules,
            redactedPaths
          });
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
            ? redactTextValue(args, {
              activeRules: toolRules,
              sources: [],
              silenced,
              depth: 0,
              onlyFileRules,
              redactedPaths
            })
            : redactValue(args, {
              activeRules: toolRules,
              rootMessage: null,
              silenced,
              onlyFileRules,
              redactedPaths
            });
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

module.exports = {
  annotateFileSources, findSensitiveContent, redactSensitiveContent,
  summarizeSensitiveContent, groupMatchesByText
};
