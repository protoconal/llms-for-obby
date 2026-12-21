// Two alternating JSON snapshots, <base>-0.json and <base>-1.json. Each save writes the slot the previous save
// did not use, so an interrupted write leaves the last good snapshot intact. On load the highest sequence wins.
class SnapshotFile {
  constructor(adapter, base, { label, unsupported }) {
    this.adapter = adapter;
    this.base = base;
    this.label = label;
    this.unsupported = unsupported;
    this.sequence = 0;
  }
  paths() { return [0, 1].map(slot => `${this.base}-${slot}.json`); }
  // Returns the newest record, or null when no snapshot exists. `isValid(record)` checks the caller's own fields.
  async load(isValid) {
    const { adapter } = this;
    if (!adapter || !adapter.exists || !adapter.read || !adapter.write) throw new Error(this.unsupported);
    const records = [];
    for (const path of this.paths()) {
      if (!(await adapter.exists(path))) continue;
      let record;
      try { record = JSON.parse(await adapter.read(path)); }
      catch { throw new Error(`${this.label} ${path} is unreadable. Restore it before continuing.`); }
      if (!record || record.version !== 1 || !Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
          !isValid(record)) {
        throw new Error(`${this.label} ${path} is invalid. Restore it before continuing.`);
      }
      records.push(record);
    }
    if (!records.length) return null;
    records.sort((a, b) => b.sequence - a.sequence);
    this.sequence = records[0].sequence;
    return records[0];
  }
  async save(fields) {
    const sequence = this.sequence + 1;
    await this.adapter.write(`${this.base}-${sequence % 2}.json`, JSON.stringify({ version: 1, sequence, ...fields }));
    this.sequence = sequence;
  }
  async remove() {
    for (const path of this.paths()) if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }
}

module.exports = { SnapshotFile };
