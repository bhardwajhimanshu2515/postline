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

/** One kind of work the assistant says it did for a post. Counts only, never content. */
export interface AiWork {
  step: "web_search" | "read_page" | "read_file" | "draft" | "design" | "other";
  count: number;
  words_read: number;
  words_written: number;
}

export interface PostDetail {
  /** Reported by the assistant, only if the user turned this on. */
  work?: AiWork[];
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

/** Shown in the chat straight after a post is scheduled or published. */
export interface Receipt {
  receipt: true;
  /** When it goes out (scheduled) or went out (published), epoch ms. */
  at: number;
  scheduled: boolean;
  preview: string;
  work: AiWork[];
}

export interface Stats {
  days: number;
  generatedAt: number;
  account: string;
  signInExpiresAt: number;
  /** Whether the user agreed to work estimates when connecting. */
  sharesWork: boolean;
  published: number;
  failed: number;
  retried: number;
  events: PostEvent[];
  upcoming: { at: number; preview: string }[];
}
