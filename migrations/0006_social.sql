-- 0006_social.sql
-- Instagram / Facebook messages and comments of the Yammbo page land in the same inbox
-- as the website chat (see src/social.ts). Phase 1: the Worker only writes a DRAFT reply
-- for the team; nothing is sent to Meta.

ALTER TABLE conversations ADD COLUMN channel TEXT;     -- NULL = website widget; instagram | messenger | ig_comment | fb_comment
ALTER TABLE conversations ADD COLUMN social TEXT;      -- JSON: { from, name, username, postId, commentId, permalink, caption }
ALTER TABLE conversations ADD COLUMN draft TEXT;       -- suggested reply to the latest message (NULL once the team answered)
ALTER TABLE conversations ADD COLUMN draft_kind TEXT;  -- llm | fixed | blocked | failed
ALTER TABLE conversations ADD COLUMN draft_at INTEGER;
ALTER TABLE conversations ADD COLUMN draft_meta TEXT;  -- JSON: { provider, model, lang, intent, flags, rejected, ms }
CREATE INDEX idx_conversations_channel ON conversations (channel, updated_at);
