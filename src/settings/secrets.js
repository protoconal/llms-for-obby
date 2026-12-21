const CURRENT_PREFIX = "llms-for-obby-";
const PROVIDER_PREFIX = `${CURRENT_PREFIX}provider-`;
const SETTING_PREFIX = `${CURRENT_PREFIX}setting-`;
// Releases before the rename stored secrets under the old name. They are still read, and move to the new IDs (and the
// old entries are blanked) the next time settings are saved.
const LEGACY_PREFIX = "llms-for-obsidian-";
// Top-level settings that hold credentials.
const SECRET_SETTINGS = Object.freeze(["chromaToken"]);

// Obsidian 1.11.4 and later keep secrets outside the vault, in the operating system's keychain where available.
function secretStorage(app) {
  const store = app?.secretStorage;
  return store && typeof store.getSecret === "function" && typeof store.setSecret === "function" ? store : null;
}

function secureStorageAvailable(app) {
  return secretStorage(app) !== null;
}

// Secret IDs are lowercase alphanumerics and dashes. Provider IDs are UUIDs, so the mapping is stable and unique.
function slug(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

function providerSecretId(provider) {
  return `${PROVIDER_PREFIX}${slug(provider.id)}`;
}

function settingSecretId(name) {
  return `${SETTING_PREFIX}${slug(name)}`;
}

function legacySecretId(id) {
  return LEGACY_PREFIX + id.slice(CURRENT_PREFIX.length);
}

// Stores a value, or blanks the entry when it is empty (secret storage cannot delete entries). An entry under the
// pre-rename ID is always blanked so a stale copy of the key does not linger.
function writeSecret(store, id, value) {
  if (value) {
    if (store.getSecret(id) !== value) store.setSecret(id, value);
  } else if (store.getSecret(id)) {
    store.setSecret(id, "");
  }
  const old = legacySecretId(id);
  if (store.getSecret(old)) store.setSecret(old, "");
}

// Loads credentials from secret storage into memory. Returns true when plaintext credentials from an older
// data.json, or secrets under the pre-rename IDs, are present and must be saved again.
function resolveSecrets(settings, app) {
  const store = secretStorage(app);
  let legacy = false;
  const load = (holder, field, id) => {
    if (typeof holder[field] !== "string") holder[field] = "";
    if (!store) return;
    const stored = store.getSecret(id);
    const old = stored ? null : store.getSecret(legacySecretId(id));
    if (stored) holder[field] = stored;
    else if (old) { holder[field] = old; legacy = true; }
    else if (holder[field]) legacy = true;
  };
  for (const provider of settings.modelProviders || []) load(provider, "key", providerSecretId(provider));
  for (const name of SECRET_SETTINGS) load(settings, name, settingSecretId(name));
  if (store && (settings.chatKey || settings.embeddingKey)) legacy = true;
  return legacy;
}

// The object written to data.json. Credentials go to secret storage and are left out of the file. Without secret
// storage (older Obsidian) they stay in the file, because dropping them would silently break chat.
function persistableSettings(settings, app) {
  const store = secretStorage(app);
  // chatKey and embeddingKey are derived from the selected providers and the environment at runtime.
  const { chatKey: _chatKey, embeddingKey: _embeddingKey, ...saved } = settings;
  saved.modelProviders = (settings.modelProviders || []).map(provider => {
    const { key, ...rest } = provider;
    if (!store) return key ? { ...rest, key } : rest;
    writeSecret(store, providerSecretId(provider), key);
    return rest;
  });
  if (store) {
    for (const name of SECRET_SETTINGS) {
      writeSecret(store, settingSecretId(name), settings[name]);
      delete saved[name];
    }
  }
  return saved;
}

function clearProviderSecret(app, provider) {
  const store = secretStorage(app);
  if (store) writeSecret(store, providerSecretId(provider), "");
}

module.exports = { SECRET_SETTINGS, clearProviderSecret, persistableSettings, providerSecretId, resolveSecrets,
  secureStorageAvailable, settingSecretId };
