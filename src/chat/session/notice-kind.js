const PRIVACY_NOTICE = "privacy";
const LEGACY_PRIVACY_PREFIX = "Privacy scan ";

// Privacy scan notices carry kind "privacy"; the prefix check only covers notices saved before the tag existed.
function isPrivacyNotice(message) {
  return message?.role === "notice" &&
    (message.kind === PRIVACY_NOTICE || (message.kind === undefined && typeof message.content === "string" && message.content.startsWith(LEGACY_PRIVACY_PREFIX)));
}

module.exports = { PRIVACY_NOTICE, isPrivacyNotice };
