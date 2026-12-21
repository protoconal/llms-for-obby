const { Modal } = require("obsidian");

function promptFullContext(app, mode, hasGap = false) {
  console.log("[LLMs for Obsidian] archive prompt start");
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
      ? "The encrypted archive may contain sensitive notes, requests, tool results and reasoning. Extra context is kept only in memory until export."
      : "Import creates a new chat. Chat data and restored attachments will be stored unencrypted in this vault. Permissions are not restored." });
    if (hasGap) modal.contentEl.createEl("p", {
      text: "Some earlier request details are unavailable because they were not captured or the plugin was restarted."
    });
    let file;
    if (mode === "import") {
      file = modal.contentEl.createEl("input");
      file.type = "file";
      file.accept = ".7z,application/x-7z-compressed";
      file.setAttribute("aria-label", "Encrypted 7z archive");
    }
    const password = modal.contentEl.createEl("input");
    password.type = "password";
    password.autocomplete = "new-password";
    password.setAttribute("aria-label", "Archive password");
    let confirmation;
    if (mode === "export") {
      confirmation = modal.contentEl.createEl("input");
      confirmation.type = "password";
      confirmation.autocomplete = "new-password";
      confirmation.setAttribute("aria-label", "Confirm archive password");
    }
    const error = modal.contentEl.createEl("p", { attr: { role: "alert" } });
    const buttons = modal.contentEl.createDiv();
    buttons.createEl("button", { text: mode === "export" ? "Export" : "Import" }).addEventListener("click", () => {
      if (!password.value) { error.setText("Enter an archive password."); return; }
      if (confirmation && password.value !== confirmation.value) { error.setText("Passwords do not match."); return; }
      if (file && !file.files?.length) { error.setText("Choose an encrypted 7z archive."); return; }
      finish({ password: password.value, file: file?.files[0] || null });
    });
    buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => finish(null));
    modal.onClose = () => {
      console.log("[LLMs for Obsidian] archive prompt closed");
      if (!settled) { settled = true; resolve(null); }
      password.value = "";
      if (confirmation) confirmation.value = "";
    };
    modal.open();
    console.log("[LLMs for Obsidian] archive prompt opened");
  });
}

module.exports = { promptFullContext };
