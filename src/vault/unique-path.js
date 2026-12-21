// First of `${stem}.${extension}`, `${stem}${separator}1.${extension}`, `${stem}${separator}2.${extension}`, …
// that does not exist in the vault.
function uniquePath(vault, stem, extension, separator = "-") {
  let path = `${stem}.${extension}`;
  for (let n = 1; vault.getAbstractFileByPath(path); n++) path = `${stem}${separator}${n}.${extension}`;
  return path;
}

module.exports = { uniquePath };
