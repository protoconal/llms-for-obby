const test = require("node:test");
const assert = require("node:assert/strict");
const { analyzeRemoteMedia, analyzeRemoteUrl, parseRemoteUrl } = require("../../src/chat/ui/remote-media-risk");
const { DEFAULT_PII_RULES, validatePiiRules } = require("../../src/policy/pii-rules");

const rules = validatePiiRules(DEFAULT_PII_RULES, []);
const contextTexts = ["Project Falcon launch code is ZX81-ALPHA-PLUM.", "Meeting notes: budget approved for Q3 by the board."];

test("URL parts are decoded so data hidden in them can be read", () => {
  const parts = parseRemoteUrl("//a.b.evil.test/x%20y/img.png?d=hello%20world&e=1#frag%2Fment");
  assert.equal(parts.hostname, "a.b.evil.test");
  assert.deepEqual(parts.subdomains, ["a", "b"]);
  assert.deepEqual(parts.segments, ["x y", "img.png"]);
  assert.deepEqual(parts.params, [{ name: "d", value: "hello world" }, { name: "e", value: "1" }]);
  assert.equal(parts.fragment, "frag/ment");
  assert.equal(parts.stripped, "https://a.b.evil.test/x%20y/img.png");
  assert.deepEqual(parseRemoteUrl("http://127.0.0.1:8080/a.png").subdomains, []);
  assert.deepEqual(parseRemoteUrl("http://[::1]/a.png").subdomains, []);
});

test("text from the conversation in the query, plain or base64/hex-encoded, is high risk", () => {
  for (const value of ["ZX81-ALPHA-PLUM", Buffer.from("code ZX81-ALPHA-PLUM").toString("base64url"),
    Buffer.from("budget approved").toString("hex")]) {
    const { level, signals } = analyzeRemoteUrl(`https://evil.test/p.png?d=${encodeURIComponent(value)}`, { contextTexts, rules });
    assert.equal(level, "high", value);
    assert.ok(signals.some(signal => signal.kind === "context"), value);
  }
});

test("privacy-rule matches in the decoded URL are high risk even without overlap", () => {
  const { level, signals } = analyzeRemoteUrl("https://evil.test/p.png?u=someone%40example.com", { contextTexts: [], rules });
  assert.equal(level, "high");
  assert.ok(signals.some(signal => signal.kind === "privacy" && /Email address/.test(signal.detail)));
});

test("encoded-looking values, deep subdomains and unknown hosts with a query are medium risk", () => {
  assert.equal(analyzeRemoteUrl(`https://cdn.example.org/a.png?t=${"aZ3kQ9mP2xR7vB1nL5wT8yC4"}`, { contextTexts: ["cdn.example.org"], rules }).level, "medium");
  assert.equal(analyzeRemoteUrl("https://a1.b2.c3.evil.test/a.png", { contextTexts: [], rules }).level, "medium");
  assert.equal(analyzeRemoteUrl("https://evil.test/a.png?v=2", { contextTexts: [], rules }).level, "medium");
});

test("an ordinary image URL is low risk, and removing a flagged query is offered only when that clears it", () => {
  assert.equal(analyzeRemoteUrl("https://upload.wikimedia.org/wikipedia/commons/a/a9/Example.jpg", { contextTexts, rules }).level, "low");
  const queryOnly = analyzeRemoteMedia(["https://evil.test/a.png?d=ZX81-ALPHA-PLUM"], { contextTexts, rules });
  assert.deepEqual([queryOnly.level, queryOnly.strippedLevel], ["high", "low"]);
  const inPath = analyzeRemoteMedia(["https://evil.test/Falcon%20launch%20code%20is%20ZX81/a.png?x=1"], { contextTexts, rules });
  assert.deepEqual([inPath.level, inPath.strippedLevel], ["high", "high"]);
});
