const { Modal } = require("obsidian");

function promptFullContext(app, mode, hasGap = false) {
  return new Promise(resolve => {
    const modal = new Modal(app);
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      modal.close();
      resolve(value);
    };
    modal.titleEl.setText(mode === "export" ? "Export full chat context" : "Import full chat context");
    modal.contentEl.createEl("p", { text: mode === "export"
      ? "The zip archive is not encrypted and may contain sensitive notes, requests, tool results and reasoning. Extra context is kept only in memory until export."
      : "Import creates a new chat. Chat data and restored attachments will be stored unencrypted in this vault. Permissions are not restored." });
    if (hasGap) modal.contentEl.createEl("p", {
      text: "Some earlier request details are unavailable because they were not captured or the plugin was restarted."
    });
    let file;
    if (mode === "import") {
      file = modal.contentEl.createEl("input");
      file.type = "file";
      file.accept = ".zip,application/zip";
      file.setAttribute("aria-label", "Full-context zip archive");
    }
    const error = modal.contentEl.createEl("p", { attr: { role: "alert" } });
    const buttons = modal.contentEl.createDiv();
    buttons.createEl("button", { text: mode === "export" ? "Export" : "Import" }).addEventListener("click", () => {
      if (file && !file.files?.length) { error.setText("Choose a zip archive."); return; }
      finish({ file: file?.files[0] || null });
    });
    buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => finish(null));
    modal.onClose = () => { if (!settled) { settled = true; resolve(null); } };
    modal.open();
  });
}

module.exports = { promptFullContext };
