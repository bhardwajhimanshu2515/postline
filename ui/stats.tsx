import { App } from "@modelcontextprotocol/ext-apps";
import { type ReactNode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  CostByModelChart, CostTreemap, LatencyChart, RateLimitMeter,
  Sparkline, TokenUsageChart, TraceWaterfall, UsageHeatmap, type TraceSpan, type UsageRecord,
} from "tokencharts";
import "tokencharts/styles.css";
import type { AiWork, PostEvent, Receipt, Stats } from "../src/stats-types";
import "./stats.css";

const DAY = 86_400_000;
const MAX_CHARS = 3000; // LinkedIn's post length
const DAILY_LIMIT = 150; // LinkedIn's requests per member per day
// tokencharts groups by UTC day; shift times so days match the viewer's clock.
const local = (ms: number) => ms - new Date(ms).getTimezoneOffset() * 60_000;
const dayOf = (ms: number) => Math.floor(local(ms) / DAY);
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const LABEL = { published: "Published", retried: "Retried", failed: "Failed" };
const FORMAT: Record<string, string> = { text: "Text", image: "Image", images: "Images", video: "Video", carousel: "Carousel", poll: "Poll", link: "Link card", reshare: "Reshare", unknown: "Not recorded" };
const plain = (v: number) => Math.round(v).toLocaleString("en-US");
const short = (t: string) => (t.length > 24 ? `${t.slice(0, 22).trimEnd()}…` : t);

const NONE = { input: 0, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0 };
/** One post as a tokencharts record: main text, hashtags and links take three of its token slots. */
const toRecord = (e: PostEvent): UsageRecord => ({
  timestamp: local(e.at),
  model: FORMAT[e.format] ?? e.format,
  usage: e.detail ? { ...NONE, input: e.detail.tokens.body, cachedInput: e.detail.tokens.hashtags, cacheWrite: e.detail.tokens.links } : NONE,
  cost: 0, // posting to LinkedIn is free
  latencyMs: e.durationMs ?? undefined,
  status: e.status === "published" ? "ok" : "error",
  tags: { post: short(e.detail?.preview ?? "Not recorded") },
});

const STEP = { web_search: "Web searches", read_page: "Pages read", read_file: "Files read", draft: "Writing", design: "Design", other: "Other" };
const wordsToTokens = (w: number) => Math.round((w * 4) / 3);

/** Work the assistant reported for a post, one tokencharts record per kind. */
const toWork = (work: AiWork[], at: number, preview: string): UsageRecord[] =>
  work.map((w) => ({
    timestamp: local(at),
    model: STEP[w.step],
    requests: w.count,
    usage: { ...NONE, input: wordsToTokens(w.words_read), output: wordsToTokens(w.words_written) },
    cost: 0,
    tags: { post: short(preview) },
  }));
const workRecords = (e: PostEvent) => toWork(e.detail?.work ?? [], e.at, e.detail?.preview ?? "");

function Panel({ title, note, wide, children }: { title: string; note?: string; wide?: boolean; children: ReactNode }) {
  return (
    <section className={wide ? "wide" : undefined}>
      <h2>{title}</h2>
      {note && <p className="muted">{note}</p>}
      <div className="chart">{children}</div>
    </section>
  );
}

function Tile({ label, value, trend, bad }: { label: string; value: string; trend?: number[]; bad?: boolean }) {
  return (
    <div className={bad ? "bad" : undefined}>
      <div><b>{value}</b>{trend?.some(Boolean) && <Sparkline values={trend} width={64} height={24} />}</div>
      <span>{label}</span>
    </div>
  );
}

function spansOf(e: PostEvent): TraceSpan[] {
  const steps = e.detail!.steps;
  const end = Math.max(e.durationMs ?? 0, ...steps.map((s) => s.end));
  return [
    { id: "post", name: "Publish", kind: "agent", start: 0, end, status: e.status === "published" ? "ok" : "error" },
    ...steps.map((s, i): TraceSpan => ({
      id: String(i), parentId: "post", name: s.name, kind: s.name === "Create post" ? "retrieval" : "tool", start: s.start, end: s.end, status: s.ok ? "ok" : "error",
    })),
  ];
}

function ReceiptView({ r }: { r: Receipt }) {
  const work = toWork(r.work, r.at, r.preview);
  const sum = (k: "input" | "output") => work.reduce((a, x) => a + x.usage[k], 0);
  return (
    <main>
      <h1>{r.scheduled ? `Scheduled for ${when(r.at)}` : "Posted to LinkedIn"}</h1>
      <p className="muted">{r.preview}</p>
      {work.length ? (
        <>
          <div className="tiles">
            <Tile label="Tokens used (estimate)" value={plain(sum("input") + sum("output"))} />
            <Tile label="Read" value={plain(sum("input"))} />
            <Tile label="Written" value={plain(sum("output"))} />
            <Tile label="Steps" value={plain(r.work.reduce((a, w) => a + w.count, 0))} />
          </div>
          <div className="grid">
            <Panel title="Where the tokens went"><CostByModelChart data={work} metric="tokens" /></Panel>
            <Panel title="Steps taken"><CostByModelChart data={work} metric="requests" /></Panel>
            <Panel wide title="Share of the work"><CostTreemap data={work.filter((x) => x.usage.input + x.usage.output > 0)} by="model" metric="tokens" height={150} /></Panel>
          </div>
          <p className="waiting">Worked out by Postline from the steps and word counts the AI reported. Real usage is usually higher, because the AI re-reads the chat as it works.</p>
        </>
      ) : <p className="waiting">The AI didn't report its work for this post.</p>}
    </main>
  );
}

function View({ d }: { d: Stats }) {
  const start = local(d.generatedAt - (d.days - 1) * DAY);
  const end = local(d.generatedAt);
  const last = dayOf(d.generatedAt);
  const perDay = (value: (e: PostEvent) => number) =>
    Array.from({ length: d.days }, (_, i) => d.events.filter((e) => dayOf(e.at) === last - d.days + 1 + i).reduce((a, e) => a + value(e), 0));
  const published = d.events.filter((e) => e.status === "published");
  const sized = published.filter((e) => e.detail);
  const tokensOf = (e: PostEvent) => (e.detail ? e.detail.tokens.body + e.detail.tokens.hashtags + e.detail.tokens.links : 0);
  const total = sized.reduce((a, e) => a + tokensOf(e), 0);
  const timed = published.filter((e) => e.durationMs !== null);
  const latest = sized.at(-1);
  const traced = d.events.filter((e) => e.detail?.steps.length).at(-1);
  const hashtags = sized.flatMap((e) => e.detail!.hashtags.map((h): UsageRecord => ({ ...toRecord(e), latencyMs: undefined, tags: { hashtag: h } })));
  const work = published.flatMap(workRecords);
  const workTokens = work.reduce((a, r) => a + r.usage.input + r.usage.output, 0);
  const errors = d.events.filter((e) => e.error).slice(-5).reverse();
  const daysLeft = Math.max(0, Math.floor((d.signInExpiresAt - d.generatedAt) / DAY));
  const missing = published.length - sized.length;
  return (
    <main>
      <h1>Postline stats</h1>
      <p className="muted">{d.account} on LinkedIn, last {d.days} days</p>
      <div className="tiles">
        <Tile label="Published" value={plain(d.published)} trend={perDay((e) => (e.status === "published" ? 1 : 0))} />
        <Tile label={d.retried ? `Failed (${d.retried} retried)` : "Failed"} value={plain(d.failed)} trend={perDay((e) => (e.status === "failed" ? 1 : 0))} bad={d.failed > 0} />
        <Tile label="Text tokens (estimate)" value={sized.length ? plain(total) : "–"} trend={perDay((e) => (e.status === "published" ? tokensOf(e) : 0))} />
        <Tile label="Scheduled" value={plain(d.upcoming.length)} />
      </div>
      {daysLeft < 10 && <p className="notice">Your LinkedIn sign-in ends in {daysLeft} {daysLeft === 1 ? "day" : "days"}. Reconnect Postline to keep scheduling.</p>}

      <div className="grid">
        {work.length > 0 && (
          <>
            <Panel wide title={`AI work behind your posts: about ${plain(workTokens)} tokens`} note="Worked out by Postline from the steps and word counts the AI reported. An estimate: real usage is usually higher, because the AI re-reads the chat as it works.">
              <TokenUsageChart data={work} start={start} end={end} height={210} kinds={["input", "output"]} labels={{ input: "Read", output: "Written" }} />
            </Panel>
            <Panel title="Where the tokens went" note="Estimated tokens by kind of work.">
              <CostByModelChart data={work} metric="tokens" />
            </Panel>
            <Panel title="Steps taken" note="How many times the AI did each thing.">
              <CostByModelChart data={work} metric="requests" />
            </Panel>
            <Panel wide title="AI work per post" note="Estimated tokens.">
              <CostByModelChart data={work} by="tag:post" metric="tokens" limit={7} />
            </Panel>
          </>
        )}
        {sized.length > 0 && (
          <Panel wide title="Post size per day" note={`Estimated tokens in the post text itself, not the work behind it.${missing ? ` ${missing} earlier ${missing === 1 ? "post isn't" : "posts aren't"} included.` : ""}`}>
            <TokenUsageChart data={sized.map(toRecord)} start={start} end={end} height={210} labels={{ input: "Main text", cachedInput: "Hashtags", cacheWrite: "Links" }} />
          </Panel>
        )}
        {sized.length > 1 && (
          <Panel title="Share of text by post" note="Each box is a post. Bigger means longer text.">
            <CostTreemap data={sized.map(toRecord)} by="tag:post" metric="tokens" limit={12} height={240} />
          </Panel>
        )}
        {hashtags.length > 0 && (
          <Panel title="Top hashtags" note="Number of posts using each one.">
            <CostByModelChart data={hashtags} by="tag:hashtag" metric="requests" limit={7} />
          </Panel>
        )}
        {sized.length > 1 && (
          <Panel title="Longest posts" note="Estimated tokens.">
            <CostByModelChart data={sized.map(toRecord)} by="tag:post" metric="tokens" limit={7} />
          </Panel>
        )}
        <Panel title="Publishing calendar" note="Posts published each day.">
          <UsageHeatmap data={published.map(toRecord)} metric="requests" start={start} end={end} cellSize={16} />
        </Panel>
        <Panel title="Limits">
          <RateLimitMeter
            limits={[
              ...(latest ? [{ label: "Characters in your latest post", used: latest.detail!.chars.body + latest.detail!.chars.hashtags + latest.detail!.chars.links, limit: MAX_CHARS, format: plain }] : []),
              { label: "Posts today, of LinkedIn's daily limit", used: d.events.filter((e) => dayOf(e.at) === last).length, limit: DAILY_LIMIT, format: plain },
              { label: "Days used of your 60-day sign-in", used: Math.max(0, 60 - daysLeft), limit: 60, format: plain },
            ]}
          />
        </Panel>
        {timed.length > 0 && (
          <Panel title="Time to publish" note="Typical (p50) and slowest (p95), uploads included.">
            <LatencyChart data={timed.map(toRecord)} granularity="day" start={start} end={end} height={200} percentiles={[50, 95]} />
          </Panel>
        )}
        {traced && (
          <Panel wide title="Latest post, step by step" note={`${traced.detail!.preview} (${when(traced.at)})`}>
            <TraceWaterfall spans={spansOf(traced)} hideStats hideLegend highlightMostExpensive={false} />
          </Panel>
        )}
        <section className={d.upcoming.length ? undefined : "wide"}>
          <h2>Errors</h2>
          {errors.length ? (
            <ul>{errors.map((e, i) => <li key={i}><span className="when">{when(e.at)}</span>{LABEL[e.status]}: {e.error}</li>)}</ul>
          ) : <p className="muted">No errors in this period.</p>}
        </section>
        {d.upcoming.length > 0 && (
          <section>
            <h2>Coming up</h2>
            <ul>{d.upcoming.slice(0, 5).map((u, i) => <li key={i}><span className="when">{when(u.at)}</span>{u.preview}</li>)}</ul>
          </section>
        )}
      </div>
      {!d.sharesWork && <p className="waiting">Want to see the AI work behind each post? Reconnect Postline and turn on work estimates.</p>}
      {(!timed.length || !traced) && <p className="waiting">Time to publish and the step-by-step timeline appear after your next post.</p>}
    </main>
  );
}

function Root() {
  const [data, setData] = useState<Stats | Receipt>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const app = new App({ name: "Postline stats", version: "1.0.0" }, {});
    const theme = (t?: string) => { if (t) document.documentElement.dataset.theme = t; };
    app.ontoolresult = (r) => {
      if (r.structuredContent) setData(r.structuredContent as unknown as Stats | Receipt);
      else setError(r.content?.map((c) => (c.type === "text" ? c.text : "")).join(" ") || "No stats came back.");
    };
    app.onhostcontextchanged = (c) => theme(c.theme);
    app.connect().then(() => theme(app.getHostContext()?.theme), () => setError("Couldn't connect to the chat."));
    return () => void app.close();
  }, []);
  if (error) return <main><p>{error}</p></main>;
  if (data && "receipt" in data) return <ReceiptView r={data} />;
  return data ? <View d={data} /> : <main><p className="muted">Loading your stats…</p></main>;
}

createRoot(document.getElementById("root")!).render(<Root />);
