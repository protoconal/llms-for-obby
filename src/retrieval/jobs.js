const { ItemView } = require("obsidian");
const { groupMatchesByText } = require("../policy/tool-policy");

const JOBS_VIEW_TYPE = "llms-jobs";

class IndexJobs {
  constructor() {
    this.items = [];
    this.destination = null;
    this.listeners = new Set();
    this.views = 0;
    this.pendingApprovals = [];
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
  requestApproval(details) {
    if (!this.views) return Promise.resolve(false);
    return new Promise(resolve => {
      this.pendingApprovals.push({ ...details, resolve });
      this.emit();
    });
  }
  decideApproval(pending, approved) {
    const index = this.pendingApprovals.indexOf(pending);
    if (index < 0) return;
    this.pendingApprovals.splice(index, 1);
    this.emit();
    pending.resolve(approved === true);
  }
  cancelApprovals() {
    for (const pending of [...this.pendingApprovals]) this.decideApproval(pending, false);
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
    this.jobs.views++;
    this.unsubscribe = this.jobs.subscribe(job => job ? this.renderJob(job) : this.render());
    this.render();
  }
  async onClose() {
    if (this.unsubscribe) this.unsubscribe();
    this.jobs.views = Math.max(0, this.jobs.views - 1);
    if (!this.jobs.views) this.jobs.cancelApprovals();
  }
  render() {
    const el = this.contentEl;
    el.empty();
    this.rows = new Map();
    el.createEl("h3", { text: "Embedding jobs" });
    el.createEl("p", { text: "Jobs are created for changed notes during indexing. Unfinished jobs are recalculated on the next run." });
    if (this.jobs.destination) el.createEl("p", { text: `Destination: ${this.jobs.destination}` });
    for (const pending of this.jobs.pendingApprovals) {
      const section = el.createEl("section");
      section.createEl("strong", { text: "Approve sending potential personal information?" });
      const source = pending.source.type === "file" ? `File: ${pending.source.path}` : "Search query";
      section.createEl("p", { text: `${source} · Embedding provider: ${pending.destination}` });
      const matches = section.createEl("ul");
      for (const group of groupMatchesByText(pending.rules)) {
        const item = matches.createEl("li");
        item.createEl("code", { text: group.text });
        item.createEl("div", { text: `Breaks: ${group.rules.join(", ")}` });
        for (const context of group.contexts) item.createEl("div", { text: `Context: ${context}` });
      }
      if (pending.rules.some(rule => rule.moreMatches)) section.createEl("p", { text: "More matches were found than are shown here." });
      section.createEl("button", { text: "Approve once" }).addEventListener("click", () => this.jobs.decideApproval(pending, true));
      section.createEl("button", { text: pending.source.type === "file" ? "Skip file" : "Block query" })
        .addEventListener("click", () => this.jobs.decideApproval(pending, false));
    }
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
