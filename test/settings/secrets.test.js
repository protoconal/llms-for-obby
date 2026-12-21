const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const mocks = { obsidian: createObsidianMock() };
const { persistableSettings, resolveSecrets, providerSecretId, settingSecretId, clearProviderSecret } =
  requireWithMocks("src/settings/secrets", mocks);
const { environmentKey } = requireWithMocks("src/settings/env-keys", mocks);
const { applyModelSelection, migrateModelProviders } = requireWithMocks("src/settings/model-providers", mocks);

function appWithSecrets(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    secretStorage: {
      getSecret: id => values.has(id) ? values.get(id) : null,
      setSecret: (id, value) => { values.set(id, value); }
    }
  };
}

const provider = (overrides = {}) => ({ id: "AAAA-1111", name: "P", type: "openai", url: "https://example.com/v1",
  chatModels: ["m"], embeddingModels: ["e"], ...overrides });

test("provider keys and the Chroma token are saved to secret storage, not to data.json", () => {
  const app = appWithSecrets();
  const settings = { chatKey: "derived", embeddingKey: "derived", chromaToken: "chroma-secret", theme: "x",
    modelProviders: [provider({ key: "sk-live" }), provider({ id: "bbbb-2222", key: "" })] };
  const saved = persistableSettings(settings, app);
  assert.equal(JSON.stringify(saved).includes("sk-live"), false);
  assert.equal(JSON.stringify(saved).includes("chroma-secret"), false);
  assert.equal("chatKey" in saved, false);
  assert.equal("embeddingKey" in saved, false);
  assert.equal(saved.theme, "x");
  assert.equal(app.values.get(providerSecretId({ id: "AAAA-1111" })), "sk-live");
  assert.equal(app.values.get(settingSecretId("chromaToken")), "chroma-secret");
  assert.equal(settings.modelProviders[0].key, "sk-live", "the in-memory settings keep their keys");
  assert.match(providerSecretId({ id: "AAAA-1111" }), /^[a-z0-9-]+$/);
});

test("saved secrets are loaded back, and plaintext keys from an older data.json are flagged for migration", () => {
  const app = appWithSecrets({ [providerSecretId({ id: "p1" })]: "from-store" });
  const settings = { chromaToken: "", modelProviders: [provider({ id: "p1" }), provider({ id: "p2", key: "old-plaintext" })] };
  assert.equal(resolveSecrets(settings, app), true);
  assert.equal(settings.modelProviders[0].key, "from-store");
  assert.equal(settings.modelProviders[1].key, "old-plaintext");
  const saved = persistableSettings(settings, app);
  assert.equal(JSON.stringify(saved).includes("old-plaintext"), false);
  assert.equal(app.values.get(providerSecretId({ id: "p2" })), "old-plaintext");
  assert.equal(resolveSecrets({ modelProviders: saved.modelProviders, chromaToken: "" }, app), false);
});

test("clearing a key or removing a provider blanks its secret", () => {
  const app = appWithSecrets();
  const settings = { modelProviders: [provider({ id: "p1", key: "k" })] };
  persistableSettings(settings, app);
  settings.modelProviders[0].key = "";
  persistableSettings(settings, app);
  assert.equal(app.values.get(providerSecretId({ id: "p1" })), "");
  settings.modelProviders[0].key = "k2";
  persistableSettings(settings, app);
  clearProviderSecret(app, { id: "p1" });
  assert.equal(app.values.get(providerSecretId({ id: "p1" })), "");
});

test("without secret storage keys stay in data.json so older Obsidian versions keep working", () => {
  const settings = { chatKey: "derived", chromaToken: "t", modelProviders: [provider({ key: "sk" }), provider({ id: "x", key: "" })] };
  const saved = persistableSettings(settings, {});
  assert.equal(saved.modelProviders[0].key, "sk");
  assert.equal("key" in saved.modelProviders[1], false);
  assert.equal(saved.chromaToken, "t");
  assert.equal("chatKey" in saved, false);
  assert.equal(resolveSecrets({ modelProviders: [provider({ key: "sk" })] }, {}), false);
});

test("environment keys apply only to the endpoint they were meant for", () => {
  const env = { LLM_CHAT_KEY: "chat-env", LLM_CHAT_URL: "https://llm.example/v1/", OPENROUTER_API_KEY: "or-env",
    LLM_EMBEDDING_KEY: "embed-env" };
  assert.equal(environmentKey("chat", "https://llm.example/v1", env), "chat-env");
  assert.equal(environmentKey("chat", "https://attacker.example/v1", env), "");
  assert.equal(environmentKey("chat", "https://openrouter.ai/api/v1", env), "or-env");
  assert.equal(environmentKey("chat", "https://openrouter.ai.attacker.example/api/v1", env), "");
  // With no URL configured, a key goes only to a loopback server.
  assert.equal(environmentKey("embedding", "http://127.0.0.1:11434", env), "embed-env");
  assert.equal(environmentKey("embedding", "https://remote.example/v1", env), "");
  assert.equal(environmentKey("chat", "not a url", env), "");
});

test("selected providers get their stored key, falling back to the environment, and never persist the fallback", () => {
  const original = { ...process.env };
  process.env.OPENROUTER_API_KEY = "or-env";
  try {
    const settings = { chatProvider: "openai", chatUrl: "https://openrouter.ai/api/v1", chatModel: "m", chatKey: "",
      embeddingProvider: "ollama", embeddingUrl: "http://127.0.0.1:11434", embeddingModel: "e", embeddingKey: "" };
    migrateModelProviders(settings);
    applyModelSelection(settings, "chat");
    applyModelSelection(settings, "embedding");
    assert.equal(settings.chatKey, "or-env");
    assert.equal(settings.embeddingKey, "");
    assert.ok(settings.modelProviders.every(item => item.key === ""));
    assert.equal(JSON.stringify(persistableSettings(settings, appWithSecrets())).includes("or-env"), false);
    settings.modelProviders[0].key = "own-key";
    applyModelSelection(settings, "chat");
    assert.equal(settings.chatKey, "own-key");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  }
});

test("secrets stored under the pre-rename IDs are still read and move to the new IDs when saved", () => {
  const legacyProvider = "llms-for-obsidian-provider-p1";
  const legacySetting = "llms-for-obsidian-setting-chromatoken";
  const app = appWithSecrets({ [legacyProvider]: "old-key", [legacySetting]: "old-token" });
  const settings = { chromaToken: "", modelProviders: [provider({ id: "p1" })] };

  assert.equal(resolveSecrets(settings, app), true, "flagged so the settings are saved again");
  assert.equal(settings.modelProviders[0].key, "old-key");
  assert.equal(settings.chromaToken, "old-token");

  persistableSettings(settings, app);
  assert.equal(app.values.get(providerSecretId({ id: "p1" })), "old-key");
  assert.equal(app.values.get(settingSecretId("chromaToken")), "old-token");
  assert.match(providerSecretId({ id: "p1" }), /^llms-for-obby-provider-/);
  assert.equal(app.values.get(legacyProvider), "", "the old entries are blanked");
  assert.equal(app.values.get(legacySetting), "");
  assert.equal(resolveSecrets({ chromaToken: "", modelProviders: [provider({ id: "p1" })] }, app), false, "nothing left to migrate");

  // Clearing a key blanks any stale pre-rename copy as well.
  const stale = appWithSecrets({ [legacyProvider]: "forgotten" });
  settings.modelProviders[0].key = "";
  persistableSettings(settings, stale);
  assert.equal(stale.values.get(legacyProvider), "");
});
