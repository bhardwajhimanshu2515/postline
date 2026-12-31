import { McpServer } from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { GrantProps } from "./env";
import { LinkedInError, deletePost, getMember, postUrl, updatePostText, type PollDuration, type Visibility } from "./linkedin";
import { type PostRequest, attachmentProblem, publish } from "./publish";
import { toCommentary } from "./littletext";
import { previewOf, readStats, recordEvent } from "./stats";
import type { AiWork, Receipt, Stats, Step } from "./stats-types";
import statsHtml from "../dist-ui/stats.html";
import {
  MAX_SCHEDULE_DAYS,
  type ScheduledRow,
  cancelScheduled,
  createScheduled,
  ensureSchema,
  formatLike,
  getScheduled,
  listScheduled,
  parsePublishAt,
} from "./schedule";

const MAX_POST_CHARS = 3000;

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };
const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

function session(): GrantProps {
  const props = getMcpAuthContext()?.props as Partial<GrantProps> | undefined;
  if (!props?.sub || !props.linkedinToken) {
    throw new LinkedInError("This connection has no LinkedIn sign-in. Reconnect the connector in Claude's settings.", 401, "auth");
  }
  if (props.linkedinTokenExpiresAt && Date.now() > props.linkedinTokenExpiresAt) {
    throw new LinkedInError(
      "Your LinkedIn sign-in expired (LinkedIn sign-ins last about 60 days). Reconnect the connector in Claude's settings.",
      401,
      "auth",
    );
  }
  return props as GrantProps;
}

async function run(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof LinkedInError) return fail(error.message);
    console.error("tool failed", error instanceof Error ? error.message : error);
    return fail("Something went wrong. Please try again in a minute.");
  }
}

// Tests against a mock LinkedIn may use http://localhost links.
const httpsUrl = z
  .string()
  .url()
  .refine(
    (u) => u.startsWith("https://") || (!!env.LINKEDIN_API_BASE && u.startsWith("http://localhost")),
    "Must be an https:// link",
  );

/** Accepts a post id or a LinkedIn post link and returns urn:li:share|ugcPost|activity:… */
function parsePostRef(value: string): string | null {
  const v = decodeURIComponent(value.trim());
  const urn = v.match(/urn:li:(share|ugcPost|activity):\d+/);
  if (urn) return urn[0];
  const act = v.match(/activity-(\d{10,})/); // linkedin.com/posts/name_slug-activity-123…
  if (act) return `urn:li:activity:${act[1]}`;
  return null;
}
const postRef = z
  .string()
  .min(5)
  .describe("The post id (urn:li:share:… / urn:li:ugcPost:…) or the post's LinkedIn link.");

const postFields = {
  text: z
    .string()
    .min(1)
    .max(MAX_POST_CHARS)
    .describe(`The post text exactly as approved by the user, up to ${MAX_POST_CHARS} characters.`),
  visibility: z
    .enum(["PUBLIC", "CONNECTIONS"])
    .default("PUBLIC")
    .describe("PUBLIC = anyone on or off LinkedIn; CONNECTIONS = 1st-degree connections only."),
  image_url: httpsUrl.optional().describe("Public https link to a JPEG, PNG or GIF to attach."),
  image_alt_text: z.string().max(4086).optional().describe("Describes the image for screen readers."),
  link_url: httpsUrl.optional().describe("Share a link card for this https URL."),
  link_title: z.string().max(400).optional().describe("Title for the link card. Required with link_url."),
  link_description: z.string().max(4086).optional().describe("Short description shown on the link card."),
  document_url: httpsUrl
    .optional()
    .describe("Public https link to a PDF (max 100 MB, up to 300 pages). Posts it as a swipeable carousel/document."),
  document_title: z.string().max(400).optional().describe("Title shown on the carousel/document. Required with document_url."),
  image_urls: z
    .array(httpsUrl)
    .min(2)
    .max(20)
    .optional()
    .describe("2 to 20 public https image links (JPEG/PNG/GIF) for a multi-image post."),
  image_alt_texts: z.array(z.string().max(4086)).max(20).optional().describe("Alt text for each of image_urls, in the same order."),
  video_url: httpsUrl.optional().describe("Public https link to an MP4 video (75 KB to 100 MB, 3 s to 30 min)."),
  video_title: z.string().max(400).optional().describe("Optional title for the video."),
  poll_question: z.string().max(140).optional().describe("Poll question, up to 140 characters. Polls can't be edited after posting."),
  poll_options: z.array(z.string().min(1).max(30)).min(2).max(4).optional().describe("2 to 4 poll options, up to 30 characters each."),
  poll_duration: z
    .enum(["ONE_DAY", "THREE_DAYS", "SEVEN_DAYS", "FOURTEEN_DAYS"])
    .optional()
    .describe("How long the poll stays open. Default SEVEN_DAYS."),
  reshare_of: postRef.optional().describe("Reshare this post (its id or link) with your text on top."),
};

const FORMAT_NOTE =
  "Write plain text: line breaks are kept, #hashtags become clickable, and characters like ( ) * _ are escaped automatically, so don't add Markdown or backslashes. @mentions show as plain text. Optionally add ONE of: an image (image_url, JPEG/PNG/GIF, max 8 MB); several images (image_urls, 2–20); a video (video_url, MP4 up to 100 MB); a PDF carousel (document_url + document_title), shown as swipeable slides; a poll (poll_question + 2–4 poll_options + poll_duration); a reshare of another post (reshare_of); or a link card (link_url + link_title; an image_url then becomes its thumbnail). Media must be at public https links.";

type PostArgs = Omit<PostRequest, "visibility" | "poll_duration" | "reshare_of"> & {
  visibility: string;
  poll_duration?: string;
  reshare_of?: string;
};

/** Builds the request, or returns an error message. */
function toRequest(args: PostArgs): PostRequest | string {
  let reshare: string | undefined;
  if (args.reshare_of) {
    const ref = parsePostRef(args.reshare_of);
    if (!ref) return "reshare_of must be a LinkedIn post link or id (urn:li:share:… / urn:li:ugcPost:…).";
    reshare = ref;
  }
  const req: PostRequest = {
    text: args.text,
    visibility: args.visibility as Visibility,
    image_url: args.image_url,
    image_alt_text: args.image_alt_text,
    image_urls: args.image_urls,
    image_alt_texts: args.image_alt_texts,
    link_url: args.link_url,
    link_title: args.link_title,
    link_description: args.link_description,
    document_url: args.document_url,
    document_title: args.document_title,
    video_url: args.video_url,
    video_title: args.video_title,
    poll_question: args.poll_question,
    poll_options: args.poll_options,
    poll_duration: args.poll_duration as PollDuration | undefined,
    reshare_of: reshare,
  };
  return attachmentProblem(req) ?? req;
}


function describeRow(r: ScheduledRow): string {
  const when = formatLike(r.run_at, r.publish_at);
  const lines = [`• ${r.id} — ${r.status.toUpperCase()} — ${when}`, `  "${r.preview}"`];
  if (r.post_urn) lines.push(`  ${postUrl(r.post_urn)}`);
  if (r.error) lines.push(`  Note: ${r.error}`);
  return lines.join("\n");
}

const STATS_URI = "ui://postline/stats.html";
const APP_MIME = "text/html;profile=mcp-app";

/** Plain-text version, for apps that can't show the charts. */
function describeStats(d: Stats): string {
  const tokens = d.events.filter((e) => e.status === "published" && e.detail);
  const times = d.events.flatMap((e) => (e.status === "published" && e.durationMs !== null ? [e.durationMs] : [])).sort((a, b) => a - b);
  const lines = [
    `Last ${d.days} days for ${d.account}: ${d.published} published, ${d.failed} failed, ${d.retried} retried. ${d.upcoming.length} scheduled.`,
  ];
  if (times.length) lines.push(`Median time to publish: ${(times[Math.floor((times.length - 1) / 2)] / 1000).toFixed(1)} s.`);
  if (tokens.length) {
    lines.push(`Post text: about ${tokens.reduce((a, e) => a + e.detail!.tokens.body + e.detail!.tokens.hashtags + e.detail!.tokens.links, 0)} tokens across ${tokens.length} posts (estimated from length; not the assistant's usage).`);
  }
  const work = d.events.filter((e) => e.status === "published").flatMap((e) => e.detail?.work ?? []);
  if (work.length) lines.push(`AI work behind these posts: about ${workTokens(work)} tokens read and written (estimated from the assistant's own report; real usage is usually higher).`);
  for (const e of d.events.filter((e) => e.error).slice(-5)) lines.push(`${new Date(e.at).toISOString().slice(0, 16)}Z ${e.status}: ${e.error}`);
  return lines.join("\n");
}

const workField = {
  ai_work: z
    .array(
      z.object({
        step: z.enum(["web_search", "read_page", "read_file", "draft", "design", "other"]),
        count: z.number().int().min(1).max(500).describe("How many times you did this."),
        words_read: z.number().int().min(0).max(2_000_000).default(0).describe("About how many words you read in total."),
        words_written: z.number().int().min(0).max(500_000).default(0).describe("About how many words you wrote in total."),
      }),
    )
    .max(12)
    .optional()
    .describe(
      "The user turned on work estimates. Report the kinds of work you did in this conversation to make THIS post, one entry per kind, with honest rough numbers. Leave it out if you did none or can't tell. Numbers only: never topics, queries, links or anything the user said.",
    ),
};

/** Words to tokens: about 4 tokens for every 3 words. */
const workTokens = (w: AiWork[]) => Math.round((w.reduce((a, x) => a + x.words_read + x.words_written, 0) * 4) / 3);

export function createServer(): McpServer {
  // The ai_work input exists only for people who agreed to it when connecting.
  const sharesWork = (getMcpAuthContext()?.props as Partial<GrantProps> | undefined)?.shareWork === true;
  const fields = sharesWork ? { ...postFields, ...workField } : postFields;
  // With consent, scheduling or publishing also shows the usage charts for that post.
  const receiptUi = sharesWork ? { _meta: { ui: { resourceUri: STATS_URI } } } : {};
  const withReceipt = (text: string, args: { text: string }, at: number, scheduled: boolean): ToolResult => {
    const work = workOf(args);
    if (!sharesWork) return ok(text);
    const receipt: Receipt = { receipt: true, at, scheduled, preview: previewOf(args.text), work: work ?? [] };
    const line = work?.length ? `\nAI work for this post: about ${workTokens(work)} tokens (estimated from the assistant's report; real usage is usually higher).` : "";
    return { ...ok(text + line), structuredContent: { ...receipt } };
  };
  const workOf = (args: object) => (sharesWork ? (args as { ai_work?: AiWork[] }).ai_work : undefined);
  const server = new McpServer({ name: env.APP_NAME || "Postline", version: "1.3.0" });

  // ------------------------------------------------------------ profile
  server.registerTool(
    "get_linkedin_profile",
    {
      title: "Get connected LinkedIn profile",
      description:
        "Shows which LinkedIn account this connector posts as (name and member id). Use it to confirm the account before posting.",
      inputSchema: z.object({}),
      annotations: { title: "Get connected LinkedIn profile", readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const s = session();
        const member = await getMember(s.linkedinToken);
        const days = Math.max(0, Math.floor((s.linkedinTokenExpiresAt - Date.now()) / 86_400_000));
        return ok(
          [
            `Connected LinkedIn account: ${member.name}`,
            `Member URN: urn:li:person:${member.sub}`,
            `LinkedIn sign-in expires in about ${days} day${days === 1 ? "" : "s"}; posts can be scheduled up to then.`,
          ].join("\n"),
        );
      }),
  );

  // ------------------------------------------------------------ publish now
  server.registerTool(
    "publish_linkedin_post",
    {
      title: "Publish LinkedIn post now",
      description: [
        "Publishes a post to the user's personal LinkedIn profile immediately.",
        "Before calling: show the user the exact final text (and any image or link) and get their explicit go-ahead. Never post a draft the user hasn't approved. For a later time, use schedule_linkedin_post instead.",
        FORMAT_NOTE,
        "Returns the post URL and its id (needed to delete it).",
      ].join(" "),
      inputSchema: z.object(fields),
      annotations: {
        title: "Publish LinkedIn post now",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      ...receiptUi,
    },
    async (args) =>
      run(async () => {
        const s = session();
        const req = toRequest(args);
        if (typeof req === "string") return fail(req);
        const startedAt = Date.now();
        const steps: Step[] = [];
        await ensureSchema(env).catch(() => undefined); // stats only; posting doesn't need it
        const { urn, url } = await publish(s.linkedinToken, env.LINKEDIN_VERSION, s.sub, req, steps).catch(async (e) => {
          const error = e instanceof LinkedInError ? e.message : "Unexpected error while publishing.";
          await recordEvent(env, { memberSub: s.sub, status: "failed", post: req, startedAt, steps, work: workOf(args), error });
          throw e;
        });
        await recordEvent(env, { memberSub: s.sub, status: "published", post: req, startedAt, steps, work: workOf(args) });
        return withReceipt(
          [
            `Posted to LinkedIn as ${s.name} (${args.visibility === "CONNECTIONS" ? "connections only" : "public"}).`,
            `View it: ${url}`,
            `Post id (to delete it later): ${urn}`,
          ].join("\n"),
          args,
          Date.now(),
          false,
        );
      }),
  );

  // ------------------------------------------------------------ schedule
  server.registerTool(
    "schedule_linkedin_post",
    {
      title: "Schedule LinkedIn post",
      description: [
        "Schedules a post to be published automatically on the user's personal LinkedIn profile at a future time. The server publishes it on its own; Claude doesn't need to be open then.",
        "Before calling: show the user the exact final text, attachments and the date/time (in their time zone), and get their explicit go-ahead.",
        "publish_at must be ISO 8601 with the user's UTC offset, e.g. 2026-11-08T09:00:00+05:30. If you don't know the user's time zone, ask.",
        `It must be at least a minute ahead and within ${MAX_SCHEDULE_DAYS} days (and before the LinkedIn sign-in expires). Posts go out within about a minute of the time.`,
        "Any image_url must still work at publishing time.",
        FORMAT_NOTE,
        "Returns a schedule id (sp_…) for list_scheduled_linkedin_posts and cancel_scheduled_linkedin_post.",
      ].join(" "),
      inputSchema: z.object({
        ...fields,
        publish_at: z.string().describe("When to publish: ISO 8601 with UTC offset, e.g. 2026-11-08T09:00:00+05:30"),
      }),
      annotations: {
        title: "Schedule LinkedIn post",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      ...receiptUi,
    },
    async (args) =>
      run(async () => {
        const s = session();
        const req = toRequest(args);
        if (typeof req === "string") return fail(req);
        const runAt = parsePublishAt(args.publish_at);
        if (runAt === null) {
          return fail("publish_at must look like 2026-11-08T09:00:00+05:30 (date, time and UTC offset).");
        }
        const minLead = Number(env.SCHEDULE_MIN_LEAD_SECONDS ?? 60) * 1000;
        if (runAt < Date.now() + minLead) {
          return fail(
            "That time is in the past or less than a minute away. Pick a later time, or use publish_linkedin_post to post now.",
          );
        }
        if (runAt > Date.now() + MAX_SCHEDULE_DAYS * 86_400_000) {
          return fail(`Posts can be scheduled up to ${MAX_SCHEDULE_DAYS} days ahead.`);
        }
        if (runAt > s.linkedinTokenExpiresAt - 10 * 60_000) {
          return fail(
            `Your LinkedIn sign-in ends ${formatLike(s.linkedinTokenExpiresAt, args.publish_at)}, before that time. Reconnect the connector to renew it (posts already scheduled are renewed too), then schedule again.`,
          );
        }
        if (args.image_url) {
          // Fail now rather than at publishing time if the image link is broken.
          const res = await fetch(args.image_url).catch(() => null);
          const type = res?.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
          await res?.body?.cancel();
          if (!res?.ok) return fail("Couldn't open the image link. Check it's public and try again.");
          if (!["image/jpeg", "image/png", "image/gif"].includes(type)) return fail("The image must be a JPEG, PNG or GIF.");
        }
        for (const [label, link] of [
          ["PDF", args.document_url],
          ["video", args.video_url],
          ...(args.image_urls ?? []).map((u) => ["image", u] as const),
        ] as const) {
          if (!link) continue;
          const res = await fetch(link).catch(() => null);
          const okLink = !!res?.ok;
          await res?.body?.cancel();
          if (!okLink) return fail(`Couldn't open the ${label} link ${link}. Check it's public and try again.`);
        }
        const row = await createScheduled(env, {
          memberSub: s.sub,
          runAt,
          publishAt: args.publish_at,
          token: s.linkedinToken,
          tokenExpiresAt: s.linkedinTokenExpiresAt,
          post: req,
          work: workOf(args),
        });
        return withReceipt(
          [
            `Scheduled for ${formatLike(runAt, args.publish_at)} as ${s.name} (${args.visibility === "CONNECTIONS" ? "connections only" : "public"}).`,
            `Schedule id: ${row.id}`,
            "It will publish automatically within about a minute of that time. List scheduled posts to check on it, or cancel it before then.",
          ].join("\n"),
          args,
          runAt,
          true,
        );
      }),
  );

  server.registerTool(
    "list_scheduled_linkedin_posts",
    {
      title: "List scheduled LinkedIn posts",
      description:
        "Lists the user's scheduled LinkedIn posts: upcoming ones, plus ones published, failed or cancelled in the last 7 days, with times, status, post links and any error.",
      inputSchema: z.object({}),
      annotations: { title: "List scheduled LinkedIn posts", readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      run(async () => {
        const s = session();
        const rows = await listScheduled(env, s.sub);
        if (rows.length === 0) return ok("No scheduled posts (upcoming or in the last 7 days).");
        return ok(rows.map(describeRow).join("\n\n"));
      }),
  );

  server.registerTool(
    "cancel_scheduled_linkedin_post",
    {
      title: "Cancel scheduled LinkedIn post",
      description:
        "Cancels a scheduled post that hasn't been published yet, by its schedule id (sp_…). Confirm with the user first. To remove a post that already went out, use delete_linkedin_post with its post id.",
      inputSchema: z.object({
        schedule_id: z
          .string()
          .regex(/^sp_[a-f0-9]{12}$/, "Must look like sp_1a2b3c4d5e6f")
          .describe("The schedule id, e.g. sp_1a2b3c4d5e6f"),
      }),
      annotations: {
        title: "Cancel scheduled LinkedIn post",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ schedule_id }) =>
      run(async () => {
        const s = session();
        const row = await cancelScheduled(env, s.sub, schedule_id);
        if (row) return ok(`Cancelled ${schedule_id} ("${row.preview}"). It won't be posted.`);
        const existing = await getScheduled(env, s.sub, schedule_id);
        if (!existing) return fail("No scheduled post with that id on this account.");
        if (existing.status === "published" && existing.post_urn) {
          return fail(
            `That post was already published: ${postUrl(existing.post_urn)}. Use delete_linkedin_post with ${existing.post_urn} to remove it.`,
          );
        }
        return fail(`That post can't be cancelled: it's ${existing.status}.`);
      }),
  );

  // ------------------------------------------------------------ stats (charts in the chat)
  server.registerResource(
    "Postline stats",
    STATS_URI,
    { title: "Postline stats", mimeType: APP_MIME, description: "Charts for show_postline_stats." },
    async () => ({ contents: [{ uri: STATS_URI, mimeType: APP_MIME, text: statsHtml, _meta: { ui: { prefersBorder: true } } }] }),
  );
  server.registerTool(
    "show_postline_stats",
    {
      title: "Show posting stats",
      description:
        "Shows charts in the chat for the user's recent posts made with this connector: a publishing calendar, estimated post size in tokens, top hashtags, how much of LinkedIn's length limit posts use, daily limit, time to publish, a step-by-step timeline of the latest post, errors and upcoming posts. The token figure is estimated from the text's length. It is NOT the number of tokens the AI assistant used, which this connector can't see; never present it as that.",
      inputSchema: z.object({ days: z.number().int().min(1).max(30).default(7).describe("How many days back to show, 1 to 30.") }),
      annotations: { title: "Show posting stats", readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: STATS_URI } },
    },
    async ({ days }) => {
      let data: Stats | undefined;
      const result = await run(async () => {
        const s = session();
        await ensureSchema(env);
        data = { ...(await readStats(env, s.sub, days)), account: s.name, signInExpiresAt: s.linkedinTokenExpiresAt, sharesWork };
        return ok(describeStats(data));
      });
      return data ? { ...result, structuredContent: { ...data } } : result;
    },
  );

  // ------------------------------------------------------------ delete
  server.registerTool(
    "delete_linkedin_post",
    {
      title: "Delete LinkedIn post",
      description:
        "Permanently deletes a published LinkedIn post by its post id (urn:li:share:… or urn:li:ugcPost:…), such as the id publish_linkedin_post returned or the link list_scheduled_linkedin_posts shows. Only posts by the connected account can be deleted. Confirm with the user first; this can't be undone.",
      inputSchema: z.object({ post_id: postRef }),
      annotations: {
        title: "Delete LinkedIn post",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ post_id }) =>
      run(async () => {
        const s = session();
        const urn = parsePostRef(post_id);
        if (!urn) return fail("That doesn't look like a LinkedIn post link or id.");
        await deletePost(s.linkedinToken, env.LINKEDIN_VERSION, urn);
        return ok(`Deleted ${urn} from ${s.name}'s LinkedIn profile.`);
      }),
  );

  // ------------------------------------------------------------ edit
  server.registerTool(
    "edit_linkedin_post",
    {
      title: "Edit LinkedIn post text",
      description:
        "Replaces the text of a post the connected account published (by its id or link). Only the text can change: LinkedIn doesn't allow editing a post's image, video, carousel or poll. Show the user the new text and get their go-ahead first. Same formatting rules as publish_linkedin_post.",
      inputSchema: z.object({
        post_id: postRef,
        text: z.string().min(1).max(MAX_POST_CHARS).describe("The complete new post text, as approved by the user."),
      }),
      annotations: {
        title: "Edit LinkedIn post text",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ post_id, text }) =>
      run(async () => {
        const s = session();
        const urn = parsePostRef(post_id);
        if (!urn) return fail("That doesn't look like a LinkedIn post link or id.");
        await updatePostText(s.linkedinToken, env.LINKEDIN_VERSION, urn, toCommentary(text));
        return ok(`Updated the text of ${urn}.\nView it: ${postUrl(urn)}`);
      }),
  );

  return server;
}
