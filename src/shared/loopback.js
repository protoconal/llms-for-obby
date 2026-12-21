const { LOOPBACK_HOSTS } = require("./constants");

// The single definition of a "local" endpoint: only the loopback hosts in LOOPBACK_HOSTS count, so private LAN
// addresses are treated like any other remote host for API keys, MCP URLs and embedding privacy.
function isLoopbackHost(hostname) {
  return typeof hostname === "string" && LOOPBACK_HOSTS.includes(hostname.toLowerCase());
}

module.exports = { isLoopbackHost };
