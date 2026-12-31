/** Shared by the Worker (src/stats.ts) and the chart view (ui/stats.tsx). */
export type EventStatus = "published" | "failed" | "retried";

/** The post text split into parts: characters, or estimated tokens. */
export interface Parts {
  body: number;
  hashtags: number;
  links: number;
}

export interface Step {
  name: string;
  /** Milliseconds after publishing started. */
  start: number;
  end: number;
  ok: boolean;
}

export interface PostDetail {
  preview: string;
  hashtags: string[];
  chars: Parts;
  /** Estimated from text length; never the AI assistant's usage. */
  tokens: Parts;
  steps: Step[];
}

export interface PostEvent {
  at: number;
  status: EventStatus;
  format: string;
  /** null when unknown (posts from before stats existed). */
  durationMs: number | null;
  error: string | null;
  detail: PostDetail | null;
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
