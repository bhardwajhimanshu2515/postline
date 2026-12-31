/**
 * Publishing stats: one small row per attempt (never the full post text), read back
 * by the show_postline_stats tool.
 */
import type { PostRequest } from "./publish";
import type { AiWork, EventStatus, Parts, PostDetail, PostEvent, Stats, Step } from "./stats-types";

export const EVENTS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS post_events (
     id TEXT PRIMARY KEY, member_sub TEXT NOT NULL, schedule_id TEXT, at INTEGER NOT NULL, status TEXT NOT NULL,
     format TEXT NOT NULL, duration_ms INTEGER NOT NULL, error TEXT, detail TEXT NOT NULL)`,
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

export const previewOf = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 77)}…` : flat;
};

/** What we keep about a post's text: sizes, hashtags and a short preview. */
export function describeText(text: string): Omit<PostDetail, "steps" | "work"> {
  const links = text.match(/https?:\/\/\S+/g) ?? [];
  const rest = text.replace(/https?:\/\/\S+/g, "");
  const hashtags = rest.match(/#[\p{L}\p{N}_]+/gu) ?? [];
  const body = rest.replace(/#[\p{L}\p{N}_]+/gu, "");
  const sizes = (of: (t: string) => number): Parts => ({ body: of(body), hashtags: of(hashtags.join(" ")), links: of(links.join(" ")) });
  return {
    preview: previewOf(text),
    hashtags: [...new Set(hashtags.map((h) => h.slice(0, 60)))].slice(0, 30),
    chars: sizes((t) => t.length),
    tokens: sizes(estimateTokens),
  };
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
  e: { memberSub: string; scheduleId?: string; status: EventStatus; post: PostRequest; startedAt: number; steps: Step[]; work?: AiWork[]; error?: string },
): Promise<void> {
  try {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO post_events (id, member_sub, schedule_id, at, status, format, duration_ms, error, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), e.memberSub, e.scheduleId ?? null, now, e.status, formatOf(e.post), now - e.startedAt, e.error ?? null, JSON.stringify({ ...describeText(e.post.text), steps: e.steps.slice(0, 40), work: e.work }))
      .run();
  } catch (err) {
    console.error("recording stats failed", err instanceof Error ? err.message : err);
  }
}

/** Reads the last `days` days. Call ensureSchema first. */
export async function readStats(env: Env, memberSub: string, days: number): Promise<Omit<Stats, "account" | "signInExpiresAt" | "sharesWork">> {
  const now = Date.now();
  const since = now - days * 86_400_000;
  const [events, older, upcoming] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT at, status, format, duration_ms, error, detail FROM post_events WHERE member_sub = ? AND at >= ? ORDER BY at LIMIT 1000`,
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
      durationMs: Number(r.duration_ms),
      error: (r.error as string | null) ?? null,
      detail: JSON.parse(String(r.detail)) as PostDetail,
    })),
    ...older.results.map((r) => ({
      at: Number(r.at),
      status: r.status as EventStatus,
      format: "unknown",
      durationMs: null,
      error: (r.error as string | null) ?? null,
      detail: null,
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
