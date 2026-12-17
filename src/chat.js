// Chat entry point: re-exports the session, views, compaction and model recommendation modules.
const { ChatSession } = require("./chat-session");
const { ChatView, ChatSessionsView, CHAT_SESSIONS_VIEW_TYPE } = require("./chat-views");
const { compactConversation } = require("./compaction");
const { recommendModel } = require("./model-recommendation");

module.exports = { ChatView, ChatSessionsView, CHAT_SESSIONS_VIEW_TYPE, ChatSession, recommendModel, compactConversation };
