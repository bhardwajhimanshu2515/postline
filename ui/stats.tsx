import { App } from "@modelcontextprotocol/ext-apps";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { LatencyChart, TokenUsageChart, type UsageRecord } from "tokencharts";
import "tokencharts/styles.css";
import type { PostEvent, Stats } from "../src/stats-types";
import "./stats.css";

const DAY = 86_400_000;
// tokencharts groups by UTC day; shift times so days match the viewer's clock.
const local = (ms: number) => ms - new Date(ms).getTimezoneOffset() * 60_000;
const dayOf = (ms: number) => Math.floor(local(ms) / DAY);
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const STATUSES = ["published", "retried", "failed"] as const;
const LABEL = { published: "Published", retried: "Retried", failed: "Failed" };

const toRecord = (e: PostEvent): UsageRecord => ({
  timestamp: local(e.at),
  model: e.format,
  usage: { input: 0, cachedInput: 0, cacheWrite: 0, output: e.textTokens ?? 0, reasoning: 0 },
  latencyMs: e.durationMs ?? undefined,
  status: e.status === "published" ? "ok" : "error",
});

function PostsPerDay({ d }: { d: Stats }) {
  const last = dayOf(d.generatedAt);
  const days = Array.from({ length: d.days }, (_, i) => last - d.days + 1 + i);
  const counts = days.map((day) => {
    const on = d.events.filter((e) => dayOf(e.at) === day);
    return { published: 0, retried: 0, failed: 0, ...Object.fromEntries(STATUSES.map((s) => [s, on.filter((e) => e.status === s).length])) };
  });
  const max = Math.max(1, ...counts.map((c) => c.published + c.retried + c.failed));
  const name = (day: number) => new Date(day * DAY).toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
  const every = Math.ceil(days.length / 5);
  return (
    <section>
      <h2>Posts per day</h2>
      <div className="days" role="img" aria-label={`${d.published} published, ${d.retried} retried and ${d.failed} failed in ${d.days} days`}>
        {counts.map((c, i) => (
          <div className="day" key={days[i]} title={`${name(days[i])}: ${STATUSES.map((s) => `${c[s]} ${s}`).join(", ")}`}>
            {STATUSES.filter((s) => c[s]).map((s) => <i key={s} className={s} style={{ height: `${(c[s] / max) * 92}%` }} />)}
            {!c.published && !c.retried && !c.failed && <i className="none" />}
          </div>
        ))}
      </div>
      <div className="axis" aria-hidden>
        {days.map((day, i) => <span key={day}>{(days.length - 1 - i) % every === 0 ? name(day) : ""}</span>)}
      </div>
      <div className="legend">{STATUSES.map((s) => <span key={s}><i className={s} />{LABEL[s]}</span>)}</div>
    </section>
  );
}

function View({ d }: { d: Stats }) {
  const start = local(d.generatedAt - (d.days - 1) * DAY);
  const end = local(d.generatedAt);
  const sized = d.events.filter((e) => e.status === "published" && e.textTokens !== null);
  const timed = d.events.filter((e) => e.status === "published" && e.durationMs !== null);
  const unsized = d.published - sized.length;
  const errors = d.events.filter((e) => e.error).slice(-5).reverse();
  const daysLeft = Math.floor((d.signInExpiresAt - d.generatedAt) / DAY);
  return (
    <main>
      <h1>Postline stats</h1>
      <p className="muted">{d.account} on LinkedIn, last {d.days} days</p>
      <div className="tiles">
        <div><b>{d.published}</b><span>Published</span></div>
        <div className={d.failed ? "bad" : ""}><b>{d.failed}</b><span>Failed</span></div>
        <div><b>{d.retried}</b><span>Retried</span></div>
        <div><b>{d.upcoming.length}</b><span>Scheduled</span></div>
      </div>
      {daysLeft < 10 && <p className="muted">Your LinkedIn sign-in ends in {Math.max(0, daysLeft)} days. Reconnect to keep scheduling.</p>}
      <PostsPerDay d={d} />
      <div className="two">
        <section>
          <h2>Post text size</h2>
          {sized.length ? (
            <TokenUsageChart data={sized.map(toRecord)} start={start} end={end} height={190} kinds={["output"]} labels={{ output: "Post text (estimated tokens)" }} />
          ) : <div className="empty">Appears after your next post.</div>}
          <p className="muted">
            Estimated from the text length. It isn't the AI assistant's token usage, which Postline can't see.
            {unsized > 0 && sized.length > 0 && ` ${unsized} older ${unsized === 1 ? "post has" : "posts have"} no estimate.`}
          </p>
        </section>
        <section>
          <h2>Time to publish</h2>
          {timed.length ? (
            <LatencyChart data={timed.map(toRecord)} granularity="day" start={start} end={end} height={190} percentiles={[50, 95]} />
          ) : <div className="empty">Appears after your next post.</div>}
        </section>
      </div>
      <section>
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
    </main>
  );
}

function Root() {
  const [data, setData] = useState<Stats>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const app = new App({ name: "Postline stats", version: "1.0.0" }, {});
    const theme = (t?: string) => { if (t) document.documentElement.dataset.theme = t; };
    app.ontoolresult = (r) => {
      if (r.structuredContent) setData(r.structuredContent as unknown as Stats);
      else setError(r.content?.map((c) => (c.type === "text" ? c.text : "")).join(" ") || "No stats came back.");
    };
    app.onhostcontextchanged = (c) => theme(c.theme);
    app.connect().then(() => theme(app.getHostContext()?.theme), () => setError("Couldn't connect to the chat."));
    return () => void app.close();
  }, []);
  if (error) return <main><p>{error}</p></main>;
  return data ? <View d={data} /> : <main><p className="muted">Loading your stats…</p></main>;
}

createRoot(document.getElementById("root")!).render(<Root />);
