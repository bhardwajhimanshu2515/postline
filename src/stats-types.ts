/** Shared by the Worker (src/stats.ts) and the chart view (ui/stats.tsx). */
export type EventStatus = "published" | "failed" | "retried";

export interface PostEvent {
  at: number;
  status: EventStatus;
  format: string;
  /** Estimated from text length. null when unknown (posts from before stats existed). */
  textTokens: number | null;
  /** null when unknown. */
  durationMs: number | null;
  error: string | null;
}

export interface Stats {
  days: number;
  generatedAt: number;
  account: string;
  signInExpiresAt: number;
  published: number;
  failed: number;
  retried: number;
  events: PostEvent[];
  upcoming: { at: number; preview: string }[];
}
