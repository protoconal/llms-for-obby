const { ItemView } = require("obsidian");

const JOBS_VIEW_TYPE = "llms-jobs";

class IndexJobs {
  constructor() {
    this.items = [];
    this.destination = null;
    this.listeners = new Set();
  }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(job = null) { for (const listener of this.listeners) listener(job); }
  begin(files, destination = null) {
    this.destination = destination;
    this.items = files.map(file => ({ path: file.path, status: "queued", error: "" }));
    this.emit();
    return this.items;
  }
  update(job, status, error = "") {
    job.status = status;
    job.error = error;
    this.emit(job);
  }
}

class JobsView extends ItemView {
  constructor(leaf, jobs) {
    super(leaf);
    this.jobs = jobs;
  }
  getViewType() { return JOBS_VIEW_TYPE; }
  getDisplayText() { return "LLM indexing jobs"; }
  getIcon() { return "list-todo"; }
  async onOpen() {
    this.unsubscribe = this.jobs.subscribe(job => job ? this.renderJob(job) : this.render());
    this.render();
  }
  async onClose() { if (this.unsubscribe) this.unsubscribe(); }
  render() {
    const el = this.contentEl;
    el.empty();
    this.rows = new Map();
    el.createEl("h3", { text: "Embedding jobs" });
    el.createEl("p", { text: "Jobs are created for changed notes during indexing. Unfinished jobs are recalculated on the next run." });
    if (this.jobs.destination) el.createEl("p", { text: `Destination: ${this.jobs.destination}` });
    if (!this.jobs.items.length) {
      el.createEl("p", { text: "No embedding jobs in the current run." });
      return;
    }
    const list = el.createEl("ul");
    for (const job of this.jobs.items) {
      const item = list.createEl("li");
      const status = item.createEl("strong", { text: job.status + ": " });
      item.createSpan({ text: job.path });
      const error = item.createEl("div", { text: job.error });
      this.rows.set(job, { status, error });
    }
  }
  renderJob(job) {
    const row = this.rows.get(job);
    if (!row) return;
    row.status.setText(job.status + ": ");
    row.error.setText(job.error);
  }
}

module.exports = { JOBS_VIEW_TYPE, IndexJobs, JobsView };
