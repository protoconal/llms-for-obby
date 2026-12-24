const test = require("node:test");
const assert = require("node:assert/strict");
const { isRemoteUrl, srcsetUrls, cssUrls, strippedUrl } = require("../../src/chat/ui/remote-media");

test("remote media URLs include network and protocol-relative URLs but not local app resources", () => {
  for (const url of ["https://evil.test/a.png?d=secret", "http://x", " HTTPS://x", "//evil.test/x", "ftp://x/y", "file:///etc/passwd"]) {
    assert.equal(isRemoteUrl(url), true, url);
  }
  for (const url of ["app://obsidian.md/x.png", "data:image/png;base64,AA", "blob:app://x", "image.png", "./a/b.png", "#anchor", "", null]) {
    assert.equal(isRemoteUrl(url), false, String(url));
  }
});

test("remote media URL checks ignore embedded whitespace and normalize scheme boundaries", () => {
  assert.equal(isRemoteUrl("ht\u0009tps://evil.test/a.png"), true);
  assert.equal(isRemoteUrl("https\u000a://evil.test/a.png"), true);
  assert.equal(isRemoteUrl(" app://obsidian.md/a.png "), false);
});

test("srcset and CSS URL extraction finds every candidate", () => {
  assert.deepEqual(srcsetUrls("a.png 1x, https://evil.test/b.png 2x,  c.png"), ["a.png", "https://evil.test/b.png", "c.png"]);
  assert.deepEqual(cssUrls(`background: url("https://evil.test/x"); @import 'https://evil.test/y.css'; b: url(z.png)`),
    ["https://evil.test/x", "https://evil.test/y.css", "z.png"]);
});

test("CSS URL extraction is case-insensitive, survives unpaired surrogates and cache eviction", () => {
  const { compiledRe2 } = require("../../src/shared/re2-cache");
  assert.deepEqual(cssUrls(`a: URL( 'https://evil.test/x' ); @IMPORT "//evil.test/y.css"`),
    ["https://evil.test/x", "//evil.test/y.css"]);
  assert.deepEqual(cssUrls("a: url(\ud800https://evil.test/x)").length, 1);
  for (let i = 0; i < 300; i++) compiledRe2(`media-fill-${i}`);
  assert.deepEqual(cssUrls("b: url(z.png)"), ["z.png"]);
});

test("stripping a media URL removes its query string and fragment only", () => {
  assert.equal(strippedUrl("https://evil.test/a/b.png?d=secret#more"), "https://evil.test/a/b.png");
  assert.equal(strippedUrl("//evil.test/p.png?x=1"), "https://evil.test/p.png");
});

test("leading control characters cannot hide a remote scheme or host", () => {
  for (const url of ["\u0001https://evil.test/?d=s", "\u0000//evil.test/x", "\u001f https://evil.test/",
    "\\/evil.test/x", "/\\evil.test/x", "\\\\evil.test/x"]) {
    assert.equal(isRemoteUrl(url), true, JSON.stringify(url));
  }
  assert.equal(isRemoteUrl("\u0001app://obsidian.md/a.png"), false);
});

test("an unparseable URL is emptied instead of keeping its query string", () => {
  assert.equal(strippedUrl("https://exa mple.test/?d=secret"), "");
});
