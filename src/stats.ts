/**
 * Publishing stats: one small row per attempt (never the post text), read back
 * by the show_postline_stats tool.
 */
import type { PostRequest } from "./publish";
import type { EventStatus, PostEvent, Stats } from "./stats-types";

export const EVENTS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS post_events (
     id TEXT PRIMARY KEY, member_sub TEXT NOT NULL, schedule_id TEXT, at INTEGER NOT NULL, status TEXT NOT NULL,
     format TEXT NOT NULL, text_tokens INTEGER NOT NULL, duration_ms INTEGER NOT NULL, error TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_events_member ON post_events (member_sub, at)`,
];

/**
 * Rough size of a text in LLM tokens: about 4 characters per token for plain
 * ASCII, fewer for emoji and other scripts. MCP servers are never told how many
 * tokens the assistant really used, so this must always be labelled an estimate.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of text) ch.charCodeAt(0) < 128 ? ascii++ : other++;
  return Math.ceil(ascii / 4 + other / 1.5);
}

export function formatOf(p: PostRequest): string {
  if (p.link_url) return "link";
  if (p.document_url) return "carousel";
  if (p.video_url) return "video";
  if (p.poll_question) return "poll";
  if (p.reshare_of) return "reshare";
  if (p.image_urls?.length) return "images";
  return p.image_url ? "image" : "text";
}

/** Saves one attempt. Stats must never break posting, so errors are only logged. */
export async function recordEvent(
  env: Env,
  e: { memberSub: string; scheduleId?: string; status: EventStatus; post: PostRequest; startedAt: number; error?: string },
): Promise<void> {
  try {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO post_events (id, member_sub, schedule_id, at, status, format, text_tokens, duration_ms, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), e.memberSub, e.scheduleId ?? null, now, e.status, formatOf(e.post), estimateTokens(e.post.text), now - e.startedAt, e.error ?? null)
      .run();
  } catch (err) {
    console.error("recording stats failed", err instanceof Error ? err.message : err);
  }
}

/** Reads the last `days` days. Call ensureSchema first. */
export async function readStats(env: Env, memberSub: string, days: number): Promise<Omit<Stats, "account" | "signInExpiresAt">> {
  const now = Date.now();
  const since = now - days * 86_400_000;
  const [events, older, upcoming] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT at, status, format, text_tokens, duration_ms, error FROM post_events WHERE member_sub = ? AND at >= ? ORDER BY at LIMIT 1000`,
    ).bind(memberSub, since),
    // Finished scheduled posts with no event: published before stats existed, or interrupted.
    env.DB.prepare(
      `SELECT updated_at AS at, status, error FROM scheduled_posts s
        WHERE member_sub = ? AND status IN ('published', 'failed') AND updated_at >= ?
          AND NOT EXISTS (SELECT 1 FROM post_events e WHERE e.schedule_id = s.id AND e.status = s.status)
        ORDER BY updated_at LIMIT 1000`,
    ).bind(memberSub, since),
    env.DB.prepare(
      `SELECT run_at AS at, preview FROM scheduled_posts WHERE member_sub = ? AND status = 'pending' ORDER BY run_at LIMIT 50`,
    ).bind(memberSub),
  ]);
  const all: PostEvent[] = [
    ...events.results.map((r) => ({
      at: Number(r.at),
      status: r.status as EventStatus,
      format: String(r.format),
      textTokens: Number(r.text_tokens),
      durationMs: Number(r.duration_ms),
      error: (r.error as string | null) ?? null,
    })),
    ...older.results.map((r) => ({
      at: Number(r.at),
      status: r.status as EventStatus,
      format: "unknown",
      textTokens: null,
      durationMs: null,
      error: (r.error as string | null) ?? null,
    })),
  ].sort((a, b) => a.at - b.at);
  const count = (s: EventStatus) => all.filter((e) => e.status === s).length;
  return {
    days,
    generatedAt: now,
    published: count("published"),
    failed: count("failed"),
    retried: count("retried"),
    events: all,
    upcoming: upcoming.results.map((r) => ({ at: Number(r.at), preview: String(r.preview) })),
  };
}
