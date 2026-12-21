const { NOTE_PII_ACTIONS } = require("../../policy/policy-values");

// actions: path -> rule id -> action; silenced: path -> rule ids; stamps: path -> mtime:size.
class NotePrivacyDefaults {
  constructor(stampOf) {
    this.stampOf = stampOf;
    this.actions = new Map();
    this.silenced = new Map();
    this.stamps = new Map();
  }
  set(path, ruleId, action) {
    const actions = this.actions.get(path) || new Map();
    actions.set(ruleId, action);
    this.actions.set(path, actions);
    if (action === "allow") {
      const silenced = this.silenced.get(path) || new Set();
      silenced.add(ruleId);
      this.silenced.set(path, silenced);
      const stamp = this.stampOf(path);
      if (stamp !== null) this.stamps.set(path, stamp);
    } else {
      const silenced = this.silenced.get(path);
      if (silenced) {
        silenced.delete(ruleId);
        if (!silenced.size) {
          this.silenced.delete(path);
          this.stamps.delete(path);
        }
      }
    }
  }
  reset(path, ruleId) {
    const actions = this.actions.get(path);
    if (actions) {
      actions.delete(ruleId);
      if (!actions.size) this.actions.delete(path);
    }
    const silenced = this.silenced.get(path);
    if (silenced) {
      silenced.delete(ruleId);
      if (!silenced.size) {
        this.silenced.delete(path);
        this.stamps.delete(path);
      }
    }
  }
  setAll(path, ruleIds, action) {
    const actions = this.actions.get(path) || new Map();
    for (const ruleId of ruleIds) {
      if (typeof ruleId !== "string" || !ruleId) continue;
      actions.set(ruleId, action);
    }
    if (!actions.size) return false;
    this.actions.set(path, actions);
    if (action === "allow") {
      this.silenced.set(path, new Set(actions.keys()));
      const stamp = this.stampOf(path);
      if (stamp !== null) this.stamps.set(path, stamp);
    } else {
      this.silenced.delete(path);
      this.stamps.delete(path);
    }
    return true;
  }
  resetPath(path) {
    if (!this.actions.has(path) && !this.silenced.has(path)) return false;
    this.actions.delete(path);
    this.silenced.delete(path);
    this.stamps.delete(path);
    return true;
  }
  clear() {
    this.actions.clear();
    this.silenced.clear();
    this.stamps.clear();
  }
  pruneStale() {
    let changed = false;
    for (const [path, stamp] of [...this.stamps]) {
      if (this.stampOf(path) === stamp) continue;
      this.stamps.delete(path);
      const actions = this.actions.get(path);
      if (actions) {
        for (const [ruleId, action] of [...actions]) {
          if (action === "allow") actions.delete(ruleId);
        }
        if (!actions.size) this.actions.delete(path);
      }
      this.silenced.delete(path);
      changed = true;
    }
    return changed;
  }
  restore(savedActions, savedStamps) {
    if (savedActions && typeof savedActions === "object") {
      for (const [path, rules] of Object.entries(savedActions)) {
        const actions = new Map();
        for (const [ruleId, action] of Object.entries(rules || {})) {
          if (!NOTE_PII_ACTIONS.includes(action)) continue;
          actions.set(ruleId, action);
          if (action === "allow") {
            const silenced = this.silenced.get(path) || new Set();
            silenced.add(ruleId);
            this.silenced.set(path, silenced);
          }
        }
        if (actions.size) this.actions.set(path, actions);
      }
    }
    if (savedStamps && typeof savedStamps === "object") {
      for (const [path, stamp] of Object.entries(savedStamps)) {
        if (typeof stamp === "string") this.stamps.set(path, stamp);
      }
    }
  }
  toJSON() {
    return {
      notePiiActions: Object.fromEntries([...this.actions].map(([path, actions]) => [path, Object.fromEntries(actions)])),
      noteAllowStamps: Object.fromEntries(this.stamps)
    };
  }
}

module.exports = { NotePrivacyDefaults };
