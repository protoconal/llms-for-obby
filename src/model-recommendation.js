function recommendModel(task) {
  const text = task.toLowerCase();
  if (/\b(embed|embedding|embeddings|vectorize)\b/.test(text)) {
    return "Embedding model: use a dedicated embedding model for indexing or semantic search, not a chat model.";
  }
  if (/\b(code|coding|program|programming|debug|refactor|function|script)\b/.test(text)) {
    return "Code-oriented chat model: choose one trained for programming and suited to your hardware.";
  }
  if (/\b(reason|reasoning|prove|proof|math|mathematics|logic)\b/.test(text)) {
    return "Reasoning-oriented chat model: choose one with enough context and capacity for multistep work.";
  }
  if (/\b(image|images|photo|picture|visual)\b/.test(text)) {
    return "Vision-language model: image input requires a compatible provider and UI; this panel currently sends text only.";
  }
  return "General-purpose instruction-tuned chat model: choose one with enough context for your notes.";
}

module.exports = { recommendModel };
