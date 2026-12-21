// WCAG 2.x contrast helpers, used to pick text that stays readable on a user-chosen colour.
// Pure black, not near-black: black and white together reach at least 4.58:1 on any colour, which near-black cannot guarantee.
const DARK_TEXT = "#000000";
const LIGHT_TEXT = "#ffffff";

function channel(value) {
  const normalized = value / 255;
  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

// Relative luminance of a #rrggbb colour, from 0 (black) to 1 (white).
function relativeLuminance(hex) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) throw new Error("Expected a #rrggbb colour.");
  const [r, g, b] = match.slice(1).map(part => channel(parseInt(part, 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// Contrast ratio between two #rrggbb colours, from 1 (identical) to 21 (black on white).
function contrastRatio(first, second) {
  const [lighter, darker] = [relativeLuminance(first), relativeLuminance(second)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

// The text colour with the higher contrast on `background`: black or white. Black wins ties.
function readableTextColor(background) {
  return contrastRatio(background, DARK_TEXT) >= contrastRatio(background, LIGHT_TEXT) ? DARK_TEXT : LIGHT_TEXT;
}

module.exports = { DARK_TEXT, LIGHT_TEXT, contrastRatio, readableTextColor, relativeLuminance };
