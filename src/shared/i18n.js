// Interface translations. Catalogs are src/locales/<language>.json in i18next JSON v4 format: flat keys,
// `{name}` placeholders and `_one`/`_other` (etc.) plural suffixes chosen with Intl.PluralRules.
// English is the source; missing keys and languages fall back to it. Obsidian restarts when its language
// changes, so the language is resolved once and not observed.
const en = require("../locales/en.json");

const LANGUAGE_CODE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
let current = { language: "en", catalog: en };

function loadCatalog(language) {
  if (language === "en") return en;
  if (!LANGUAGE_CODE.test(language)) return null;
  try {
    // esbuild bundles every src/locales/*.json for this template, so new locale files need no registry.
    return require(`../locales/${language}.json`);
  } catch {
    return null;
  }
}

function obsidianLanguage() {
  try {
    const obsidian = require("obsidian");
    if (typeof obsidian.getLanguage === "function") return obsidian.getLanguage();
  } catch {
    // Outside Obsidian (scripts, tests without the mock) the module is absent; fall through.
  }
  try {
    return globalThis.localStorage?.getItem("language") || "en";
  } catch {
    return "en";
  }
}

// Tries "pt-BR", then "pt", then English.
function setLanguage(language) {
  const requested = String(language || "en").trim() || "en";
  const candidates = [requested, requested.split("-")[0].toLowerCase()];
  for (const candidate of candidates) {
    const catalog = loadCatalog(candidate);
    if (catalog) {
      current = { language: candidate, catalog };
      return candidate;
    }
  }
  current = { language: "en", catalog: en };
  return "en";
}

function getLanguage() {
  return current.language;
}

function lookup(catalog, key, params) {
  if (params && typeof params.count === "number") {
    let category = "other";
    try {
      category = new Intl.PluralRules(catalog === en ? "en" : current.language).select(params.count);
    } catch {
      // An invalid locale tag in a catalog name falls back to the "other" form.
    }
    const plural = catalog[`${key}_${category}`] ?? catalog[`${key}_other`];
    if (typeof plural === "string" && plural) return plural;
  }
  const value = catalog[key];
  return typeof value === "string" && value ? value : null;
}

function interpolate(text, params) {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) => {
    // Values are inserted verbatim (ports and IDs must not gain separators); use formatNumber() explicitly.
    return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
  });
}

function t(key, params) {
  const text = lookup(current.catalog, key, params) ?? lookup(en, key, params) ?? key;
  return interpolate(text, params);
}

function formatNumber(value, options) {
  try {
    return new Intl.NumberFormat(current.language, options).format(value);
  } catch {
    return String(value);
  }
}

setLanguage(obsidianLanguage());

module.exports = { t, setLanguage, getLanguage, formatNumber, LANGUAGE_CODE };
