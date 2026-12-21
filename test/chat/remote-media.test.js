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

test("stripping a media URL removes its query string and fragment only", () => {
  assert.equal(strippedUrl("https://evil.test/a/b.png?d=secret#more"), "https://evil.test/a/b.png");
  assert.equal(strippedUrl("//evil.test/p.png?x=1"), "https://evil.test/p.png");
});
