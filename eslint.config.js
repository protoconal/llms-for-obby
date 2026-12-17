const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  { ignores: ["main.js", "node_modules/**", ".e2e/**", "test-data/**", "coverage/**"] },
  js.configs.recommended,
  {
    files: ["**/*.js", "**/*.cjs"],
    languageOptions: { sourceType: "commonjs", ecmaVersion: 2022, globals: { ...globals.node, ...globals.browser } },
    rules: {
      // Catch blocks may be empty only when a comment says why the error is safe to ignore.
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-unused-vars": ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_" }]
    }
  },
  { files: ["**/*.mjs"], languageOptions: { sourceType: "module", ecmaVersion: 2022, globals: { ...globals.node } } }
];
