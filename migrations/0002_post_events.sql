-- One row per publishing attempt, for show_postline_stats. The full post text is never kept.
CREATE TABLE IF NOT EXISTS post_events (
  id           TEXT PRIMARY KEY,
  member_sub   TEXT NOT NULL,              -- LinkedIn member id
  schedule_id  TEXT,                       -- sp_… for scheduled posts, NULL for "post now"
  at           INTEGER NOT NULL,           -- epoch ms (UTC)
  status       TEXT NOT NULL,              -- published | failed | retried
  format       TEXT NOT NULL,              -- text | image | images | video | carousel | poll | link | reshare
  duration_ms  INTEGER NOT NULL,           -- time to publish, uploads included
  error        TEXT,
  detail       TEXT NOT NULL               -- JSON: preview, hashtags, characters, ESTIMATED tokens, step timings
);

CREATE INDEX IF NOT EXISTS idx_events_member ON post_events (member_sub, at);
