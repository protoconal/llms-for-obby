const CONTEXT_MODES = ["none", "active", "retrieval", "both"];
const usesActiveNote = mode => mode === "active" || mode === "both";
const usesVault = mode => mode === "retrieval" || mode === "both";
// The mode that enables exactly the given sources.
const toContextMode = (active, vault) => active ? (vault ? "both" : "active") : (vault ? "retrieval" : "none");

module.exports = { CONTEXT_MODES, usesActiveNote, usesVault, toContextMode };
