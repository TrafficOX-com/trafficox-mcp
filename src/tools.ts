import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ApiError, FIX_SCOPE, ScopeError, scopeLabel, TrafficoxClient } from "./client.js";
import { MAX_PER_PAGE, pageList } from "./list.js";
import { normalize } from "./normalize.js";
import { addDomainsPreview, APPLY, createFilterPreview, removeDomainsPreview, statePreview } from "./preview.js";
import { fitResponse } from "./shape.js";

const format = z
  .enum(["popunder", "sticker", "banner"])
  .describe("Ad format. banner is in beta: an account without banner access may read banner data but its banner writes are refused");
const side = z
  .enum(["buy", "sell"])
  .describe("buy = advertiser campaigns (you pay for traffic); sell = publisher placements (you earn)");
const id = (what: string) => z.string().min(1).describe(`${what} ID (hex \`id\` or numeric \`id_numeric\`)`);
const strings = (what: string) => z.array(z.string()).optional().describe(what);

const dateNote =
  "RFC3339 (`2026-01-15T00:00:00Z`) or `2026-01-15`, UTC. Defaults to today. Max range 60 days, max lookback 90 days.";
const dateEndNote =
  "Inclusive: a date (`2026-01-15`) covers that whole day UTC; a time with seconds (`…T23:59:59Z`) includes that second.";

// Body fields shared by every stats endpoint. Values for countries/categories/os/browsers come from get_filter_values.
const statsFilters = {
  date_start: z.string().optional().describe(`Range start. ${dateNote}`),
  date_end: z.string().optional().describe(`Range end. ${dateEndNote} ${dateNote}`),
  countries: strings("ISO country codes, e.g. [\"US\", \"DE\"]"),
  categories: strings("Category names, e.g. [\"Multiniche\"] — as listed by get_filter_values and used as group_by=category keys (IDs match nothing)"),
  desktop_os: strings("Desktop OS names"),
  mobile_os: strings("Mobile OS names"),
  desktop_browsers: strings("Desktop browser names"),
  mobile_browsers: strings("Mobile browser names"),
  source_domains: strings("Source (referrer) domains"),
  isp: strings("ISP names"),
  platform: z.enum(["desktop", "mobile"]).optional(),
};

const subSize = z
  .number()
  .int()
  .min(1)
  .max(1000)
  .optional()
  .describe("Sub-rows per row (default 20, max 1000); ignored for day/hour, which return every day/hour of the range");

const subdimensionNote =
  "subdimension adds a nested `sub` breakdown to every row (must differ from group_by; day/hour are not allowed with group_by=day/hour). Too large a breakdown (rows × sub-rows over the bucket limit) is rejected — shorten the range or lower sub_size.";
const domainIdNote =
  "Rows keyed by source domain (group_by=domain, or sub rows of subdimension=source_domain) carry domain_id_numeric: the numeric domain ID that the {domain_id_numeric} URL macro sends, null for an unregistered source — use it to match these stats with a tracker that received that macro.";

const eventTypes = z
  .array(z.string().regex(/^[a-z0-9_-]{1,32}$/))
  .max(20)
  .optional()
  .describe(
    "Buy only: count only conversions of these event types (e.g. [\"ftd\"]); `untyped` = conversions received without a type. Omit for all types.",
  );
const conversionTypesNote =
  "Buy rows also carry conversions_by_type ({type: {conversions, conversion_revenue}}): signups, FTDs and sales are otherwise summed in one conversions number. Pass event_types (e.g. [\"ftd\"]) to compute conversions, conversion_revenue, cost_per_conversion, conversion_rate and profit from those types only; `untyped` = conversions received without a type.";

// group_by value → path segment, per endpoint family.
const ORDER_GROUPS = {
  country: "countries",
  category: "categories",
  browser: "browsers",
  isp: "isp",
  platform: "platform",
  domain: "domain",
  day: "daily",
  hour: "hourly",
  sub_id: "sub_ids",
} as const;

const RTB_GROUPS = {
  country: "countries",
  category: "categories",
  browser: "browsers",
  isp: "isp",
  platform: "platform",
  domain: "domains",
  day: "daily",
  hour: "hourly",
} as const;

// group_by value → path segment of /v1/{format}/{side}_stats; `order` is the per-order breakdown.
const ACCOUNT_GROUPS = {
  country: "countries",
  category: "categories",
  browser: "browsers",
  isp: "isp",
  platform: "platform",
  domain: "domain",
  order: "orders",
  day: "daily",
  hour: "hourly",
} as const;

// Sticker and banner sell rows are shaped differently from popunder ones.
const SELL_NESTED_NOTE =
  "Sticker and banner sell rows nest the counts instead: impressions {total, sold, sent_back}, then unique, earned, cpm, clicks, cpc and ctr (clicks / impressions.total, a fraction); sticker rows add desktop, mobile, blocked, ad_clicks and fallback earnings (by_format, skim_*, popunder_*), banner rows have none of those.";

const EVENT_TYPES_BUY_ONLY = "event_types filters buy conversions; sell statistics have none.";

const READ = { readOnlyHint: true, openWorldHint: true } as const;

// /v1/filters lists categories as IDs, but stats keys and the `categories` filter use names
// (ES stores names). Show names; `category_names` (id → name) arrived with admin#457.
function filterValues(raw: Record<string, unknown>) {
  const { category_names: map, ...rest } = raw;
  if (map && typeof map === "object" && Array.isArray(rest.categories)) {
    const names = map as Record<string, string>;
    return { ...rest, categories: rest.categories.map((id) => names[String(id)] ?? id) };
  }
  return {
    ...rest,
    categories_note:
      "This API version lists categories by ID; filters need names. Take names from group_by=category stats keys.",
  };
}

// List tools: the API returns every record, the MCP filters and pages.
const listParams = (states: [string, ...string[]]) => ({
  state: z.enum(states).optional().describe("Only records in this state"),
  search: z.string().optional().describe("Case-insensitive substring of the name; an exact id or id_numeric also matches"),
  page: z.number().int().min(1).optional().describe("Page number (default 1)"),
  per_page: z.number().int().min(1).max(MAX_PER_PAGE).optional().describe(`Records per page (default 50, max ${MAX_PER_PAGE})`),
});
const LIST_NOTE =
  "Returns { items, total, page, per_page, pages, counts_by_state }: total and pages count the filtered list, counts_by_state counts every record of the account regardless of filters.";

// Write tools: preview first, write only with confirm: true.
const confirm = z
  .boolean()
  .optional()
  .describe("true applies the change. Omit to get a preview; set only after the user has seen the preview and agreed.");
const CONFIRM_NOTE =
  "Two steps: without confirm=true NOTHING is changed — the tool only returns a preview of what would happen. Show the preview to the user and call again with confirm=true only after the user explicitly agrees.";

// Domain filter entries: names and/or numeric domain IDs.
const domainIds = z
  .array(z.number().int().positive())
  .optional()
  .describe(
    "Numeric domain IDs — the {domain_id_numeric} URL macro value, domain_id_numeric in domain stats. Use them when the account sees sources only as IDs.",
  );
const ENTRIES_REQUIRED = "Pass domains, domain_ids or both.";
const hasEntries = (a: { domains?: string[]; domain_ids?: number[] }) => Boolean(a.domains?.length || a.domain_ids?.length);
const ENTRIES_NOTE =
  "Takes domain names (`domains`), numeric domain IDs (`domain_ids`) or both. An account that sees sources only as Domain IDs must use domain_ids: the API refuses `domains` there. An unknown domain ID fails the whole request.";

const TIME_BY_TIME = "day/hour subdimension needs a non-time group_by (e.g. group_by=country, subdimension=day).";

function isTimeBreakdownOfTime(groupBy: string, subdimension: string | undefined) {
  return (groupBy === "day" || groupBy === "hour") && (subdimension === "day" || subdimension === "hour");
}

type Body = Record<string, unknown>;

function compact(obj: Body): Body {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

// Without confirm, a write tool answers this instead of writing.
function preview(build: () => unknown): Promise<CallToolResult> {
  return run(async () => ({ preview: await build(), apply: APPLY }));
}

// What a tool handler may return instead of bare data: rows plus notices about
// what is absent from them. A class, not a `{ data, warnings }` object literal:
// the v2 sub-id report really does answer `{ after, data: [...] }`, so duck-
// typing on a `data` key would eat a legitimate payload.
class Enriched {
  constructor(
    readonly data: unknown,
    readonly warnings?: string[],
  ) {}
}

// Adds the feed name to every `sub` row keyed by a feed id (subdimension=feed).
// Enrichment never fails the call — statistics the key IS allowed to read must
// not be lost because the names could not be fetched — but it is never silent
// either: the reason comes back as a `warnings` entry next to `data`, so a key
// with stats:read and no rtb_feeds:read yields named-less rows AND a sentence
// the model can repeat to the user.
async function withFeedNames(rows: unknown, loadFeeds: () => Promise<unknown>): Promise<Enriched> {
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) return new Enriched(rows);
  let feeds: unknown;
  try {
    feeds = await loadFeeds();
  } catch (e) {
    return new Enriched(rows, [feedNameWarning(e)]);
  }
  if (!Array.isArray(feeds)) {
    return new Enriched(rows, ["Feed names are missing: the RTB feed list came back in an unexpected shape."]);
  }
  const names = new Map<string, unknown>();
  for (const f of feeds as Record<string, unknown>[]) {
    const name = f.display_name ?? f.name ?? null;
    names.set(String(f.id), name);
    if (f.id_numeric !== undefined && f.id_numeric !== null) names.set(String(f.id_numeric), name);
  }
  for (const row of Object.values(rows as Record<string, unknown>)) {
    const sub = (row as Record<string, unknown> | null)?.sub;
    if (!sub || typeof sub !== "object" || Array.isArray(sub)) continue;
    for (const [key, subRow] of Object.entries(sub)) {
      if (subRow && typeof subRow === "object") (sub as Record<string, unknown>)[key] = { ...subRow, name: names.get(key) ?? null };
    }
  }
  return new Enriched(rows);
}

function feedNameWarning(e: unknown): string {
  if (e instanceof ScopeError) {
    return (
      `Feed names are missing: listing RTB feeds needs scope \`${scopeLabel(e.requiredScope, e.requiredLevel)}\`, ` +
      `which this API key does not have. The statistics below are complete; only the feed names could not be resolved. ${FIX_SCOPE}`
    );
  }
  if (e instanceof ApiError) {
    return `Feed names are missing: listing RTB feeds failed (${e.message}). The statistics below are complete; only the feed names could not be resolved.`;
  }
  return `Feed names are missing: listing RTB feeds failed (${e instanceof Error ? e.message : String(e)}). The statistics below are complete.`;
}

const NO_BALANCE_SCOPE =
  "`balance` is absent because this API key does not have the `account:read` scope. The balance is UNKNOWN, not zero — " +
  `do not report it as 0. ${FIX_SCOPE}`;

function ok(result: unknown): CallToolResult {
  const { data, warnings } = result instanceof Enriched ? result : new Enriched(result);
  return { content: [{ type: "text", text: fitResponse(normalize(data), warnings) }] };
}

function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function run(call: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await call());
  } catch (e) {
    if (e instanceof ApiError) return fail(e.message);
    return fail(`Request failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const enc = encodeURIComponent;

export function registerTools(server: McpServer, api: TrafficoxClient) {
  // ── Account & reference ─────────────────────────────

  server.registerTool(
    "get_account",
    {
      title: "Account",
      description: [
        "Current TrafficOX account: email, username, balance (USD).",
        "`balance` is only present when the API key carries the `account:read` scope; a key without it answers without the field and a `warnings` note — the balance is unknown, not zero.",
      ].join(" "),
      annotations: READ,
    },
    () =>
      run(async () => {
        const me = (await api.get("/v1/me")) as Record<string, unknown>;
        // A key without account:read gets /v1/me with no `balance` key at all,
        // which is not the same as a zero balance. hasOwn, not truthiness: a
        // real balance of 0 is a value and must not raise the warning.
        const hasBalance = Object.hasOwn(me, "balance");
        return new Enriched(
          { email: me.email, username: me.username, ...(hasBalance ? { balance: me.balance } : {}) },
          hasBalance ? undefined : [NO_BALANCE_SCOPE],
        );
      }),
  );

  server.registerTool(
    "get_balance_stats",
    {
      title: "Balance by day",
      description: "Daily earned/spent (USD) for the account plus totals and current balance.",
      inputSchema: { date_start: statsFilters.date_start, date_end: statsFilters.date_end },
      annotations: READ,
    },
    (a) => run(() => api.get("/v1/balance_stats", a)),
  );

  server.registerTool(
    "get_filter_values",
    {
      title: "Filter values",
      description:
        "Valid values for stats filters: countries, categories (names), desktop/mobile OS, desktop/mobile browsers, platform. Call this before filtering if unsure of exact spelling.",
      annotations: READ,
    },
    () => run(async () => filterValues((await api.get("/v1/filters")) as Record<string, unknown>)),
  );

  // ── Orders ──────────────────────────────────────────

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description: [
        "Buy orders (campaigns) or sell orders (placements) of the account for one ad format, filtered by state and name, paginated.",
        LIST_NOTE,
      ].join(" "),
      inputSchema: {
        format,
        side,
        ...listParams(["active", "paused", "pending", "suspended", "finished"]),
      },
      annotations: READ,
    },
    (a) => {
      const { format: fmt, side: sd, ...query } = a;
      return run(async () => pageList(await api.get(`/v1/${fmt}/${sd}_orders`), query));
    },
  );

  server.registerTool(
    "get_order",
    {
      title: "Order details",
      description:
        "Full order details. Buy orders include targeting (order_filter), traffic filter and the attached domain filter.",
      inputSchema: { format, side, id: id("Order") },
      annotations: READ,
    },
    (a) => run(() => api.get(`/v1/${a.format}/${a.side}_orders/${enc(a.id)}`)),
  );

  server.registerTool(
    "get_order_stats",
    {
      title: "Order statistics",
      description: [
        "Statistics of one buy or sell order grouped by a dimension.",
        "Buy rows: hits, unique, desktop, mobile, spent, cpm, conversions, cost_per_conversion, conversion_rate, conversion_revenue, winrate, profit. Banner winrate is always 0: the banner TDS logs no auction attempts, so it is not a signal there.",
        "conversions and conversion_revenue are dated by when the conversion was received (UTC), like tracker stats and list_conversion_events, while traffic and spend are dated by the click — so a day or hour can show conversions from earlier clicks, conversion_rate above 100, or conversions with 0 hits.",
        "Sell rows: total, unique, sold, sent_back, earned, cpm.",
        SELL_NESTED_NOTE,
        "group_by=sub_id is sell-only; group_by=domain is not available for sticker and banner sell orders.",
        conversionTypesNote,
        subdimensionNote,
        domainIdNote,
        "from/size/order_field/order_direction paginate sell orders only; buy orders return up to 1000 rows.",
        "For totals over all orders of the account use get_account_stats instead of calling this per order.",
      ].join(" "),
      inputSchema: {
        format,
        side,
        id: id("Order"),
        group_by: z.enum(Object.keys(ORDER_GROUPS) as [keyof typeof ORDER_GROUPS]),
        ...statsFilters,
        subdimension: z
          .enum(["country", "platform", "isp", "source_domain", "sub_id", "day", "hour"])
          .optional()
          .describe("Second-level breakdown; sub_id is sell-only"),
        sub_size: subSize,
        from: z.number().int().min(0).optional().describe("Sell only: row offset"),
        size: z.number().int().min(1).max(1000).optional().describe("Sell only: rows per page (default 50)"),
        order_field: z.string().optional().describe("Sell only: earned, sold, hits, cpm or _key"),
        order_direction: z.enum(["asc", "desc"]).optional().describe("Sell only"),
        event_types: eventTypes,
      },
      annotations: READ,
    },
    (a) => {
      const { format: fmt, side: sd, id: orderId, group_by, ...rest } = a;
      if (sd === "buy" && (group_by === "sub_id" || rest.subdimension === "sub_id")) {
        return fail("sub_id grouping is available for sell orders only.");
      }
      if (sd === "sell" && rest.event_types) return fail(EVENT_TYPES_BUY_ONLY);
      if (sd === "sell" && fmt !== "popunder" && group_by === "domain") {
        return fail(`${fmt === "sticker" ? "Sticker" : "Banner"} sell orders have no domain breakdown.`);
      }
      if (isTimeBreakdownOfTime(group_by, rest.subdimension)) return fail(TIME_BY_TIME);
      if (sd === "buy") {
        delete rest.from;
        delete rest.size;
        delete rest.order_field;
        delete rest.order_direction;
      }
      return run(() =>
        api.post(`/v1/${fmt}/${sd}_orders/${enc(orderId)}/stats/${ORDER_GROUPS[group_by]}`, compact(rest)),
      );
    },
  );

  server.registerTool(
    "get_account_stats",
    {
      title: "Account statistics (all orders)",
      description: [
        "Statistics summed over ALL buy or sell orders of one format in the account, grouped by a dimension — one call instead of one get_order_stats per order; the same numbers as the panel's Total Buy / Total Sell Stats.",
        "Rows have the same fields as get_order_stats. group_by=order gives one row per order, keyed by the order `id`, with id_numeric and name.",
        "subdimension=order splits every row by order, e.g. group_by=day + subdimension=order = each day per order.",
        "Buy totals count buy-order purchases only; RTB feed purchases are in get_rtb_stats.",
        conversionTypesNote,
        subdimensionNote,
        domainIdNote,
        "from/size/order_field/order_direction paginate sell totals only; buy totals return the largest rows (up to 10000, sticker and banner 5000).",
      ].join(" "),
      inputSchema: {
        format,
        side,
        group_by: z.enum(Object.keys(ACCOUNT_GROUPS) as [keyof typeof ACCOUNT_GROUPS]),
        ...statsFilters,
        subdimension: z
          .enum(["country", "platform", "isp", "source_domain", "order", "sub_id", "day", "hour"])
          .optional()
          .describe("Second-level breakdown; order = per order; sub_id is sell-only"),
        sub_size: subSize,
        from: z.number().int().min(0).optional().describe("Sell only: row offset"),
        size: z.number().int().min(1).max(1000).optional().describe("Sell only: rows per page"),
        order_field: z.string().optional().describe("Sell only: earned, sold, hits, cpm or _key"),
        order_direction: z.enum(["asc", "desc"]).optional().describe("Sell only"),
        event_types: eventTypes,
      },
      annotations: READ,
    },
    (a) => {
      const { format: fmt, side: sd, group_by, ...rest } = a;
      if (sd === "buy" && rest.subdimension === "sub_id") return fail("sub_id grouping is available for sell orders only.");
      if (sd === "sell" && rest.event_types) return fail(EVENT_TYPES_BUY_ONLY);
      if (group_by === "order" && rest.subdimension === "order") return fail("subdimension=order needs a group_by other than order.");
      if (isTimeBreakdownOfTime(group_by, rest.subdimension)) return fail(TIME_BY_TIME);
      if (rest.subdimension === "order") rest.subdimension = `${sd}_order` as typeof rest.subdimension;
      if (sd === "buy") {
        delete rest.from;
        delete rest.size;
        delete rest.order_field;
        delete rest.order_direction;
      }
      const segment = group_by === "order" ? `${sd}_orders` : ACCOUNT_GROUPS[group_by];
      return run(() => api.post(`/v1/${fmt}/${sd}_stats/${segment}`, compact(rest)));
    },
  );

  server.registerTool(
    "get_sub_id_report",
    {
      title: "Sub-ID report",
      description:
        "Sell-order earnings grouped by up to three sub-ID levels (sub_id_1..3), cursor-paginated: pass the returned `after` to get the next page. Works for any format; needs the hex order id.",
      inputSchema: {
        id: z.string().min(1).describe("Sell order hex `id` (numeric id is not accepted here)"),
        sub_ids: z
          .array(z.enum(["sub_id_1", "sub_id_2", "sub_id_3"]))
          .min(1)
          .max(3)
          .optional()
          .describe("Sub-ID levels to group by"),
        size: z.number().int().min(1).max(10000).optional().describe("Rows per page (default and max 10000)"),
        after: z.record(z.string(), z.string()).optional().describe("Cursor from the previous page"),
        ...statsFilters,
      },
      annotations: READ,
    },
    (a) => {
      const { id: orderId, ...rest } = a;
      return run(() => api.post(`/v2/sell_orders/${enc(orderId)}/stats/sub_ids`, compact(rest)));
    },
  );

  // ── RTB ─────────────────────────────────────────────

  server.registerTool(
    "list_rtb_feeds",
    {
      title: "List RTB feeds",
      description: [
        "RTB demand feeds (DSP endpoints) of the account for one format, filtered by state and name, paginated.",
        LIST_NOTE,
      ].join(" "),
      inputSchema: { format, ...listParams(["active", "paused"]) },
      annotations: READ,
    },
    (a) => {
      const { format: fmt, ...query } = a;
      return run(async () => pageList(await api.get(`/v1/${fmt}/rtb_feeds`), query));
    },
  );

  server.registerTool(
    "get_rtb_feed",
    {
      title: "RTB feed details",
      description: "One RTB demand feed with its settings.",
      inputSchema: { format, id: id("Feed") },
      annotations: READ,
    },
    (a) => run(() => api.get(`/v1/${a.format}/rtb_feeds/${enc(a.id)}`)),
  );

  server.registerTool(
    "get_rtb_stats",
    {
      title: "RTB statistics",
      description: [
        "RTB statistics grouped by a dimension — for the whole account, or for one feed when feed_id is given.",
        "Terms groupings return 10 rows unless `size` is set.",
        subdimensionNote,
        domainIdNote,
        "`feed` splits rows per RTB feed (popunder account-level only); feed sub rows carry the feed `name` (null for a feed no longer listed).",
      ].join(" "),
      inputSchema: {
        format,
        group_by: z.enum(Object.keys(RTB_GROUPS) as [keyof typeof RTB_GROUPS]),
        feed_id: z.string().optional().describe("Limit to one feed (hex or numeric id)"),
        ...statsFilters,
        from: z.number().int().min(0).optional().describe("Row offset"),
        size: z.number().int().min(1).max(1000).optional().describe("Rows per page (default 10)"),
        subdimension: z.enum(["country", "platform", "isp", "source_domain", "feed", "day", "hour"]).optional(),
        sub_size: subSize,
      },
      annotations: READ,
    },
    (a) => {
      const { format: fmt, group_by, feed_id, ...rest } = a;
      if (isTimeBreakdownOfTime(group_by, rest.subdimension)) return fail(TIME_BY_TIME);
      const segment = RTB_GROUPS[group_by];
      let path: string;
      if (feed_id) path = `/v1/${fmt}/rtb_feeds/${enc(feed_id)}/stats/${segment}`;
      // popunder account-level RTB stats live at the unprefixed /v1/rtb_stats
      else path = fmt === "popunder" ? `/v1/rtb_stats/${segment}` : `/v1/${fmt}/rtb_stats/${segment}`;
      if (rest.subdimension === "feed") {
        return run(async () => withFeedNames(await api.post(path, compact(rest)), () => api.get(`/v1/${fmt}/rtb_feeds`)));
      }
      return run(() => api.post(path, compact(rest)));
    },
  );

  // ── Domain filters ──────────────────────────────────

  server.registerTool(
    "list_domain_filters",
    {
      title: "List domain filters",
      description: "Domain blacklists/whitelists of the account, 20 per page.",
      inputSchema: {
        search: z.string().optional().describe("Substring of the filter name"),
        list_type: z.enum(["blacklist", "whitelist"]).optional(),
        page: z.number().int().min(1).optional(),
        length: z.number().int().min(1).max(20).optional().describe("Per page (max 20)"),
      },
      annotations: READ,
    },
    (a) => run(() => api.get("/v1/domain_filters", a)),
  );

  server.registerTool(
    "get_domain_filter",
    {
      title: "Domain filter",
      description: "One domain filter with its full domain list.",
      inputSchema: { id: z.string().min(1) },
      annotations: READ,
    },
    (a) => run(() => api.get(`/v1/domain_filters/${enc(a.id)}`)),
  );

  // ── Conversion tracking ─────────────────────────────

  server.registerTool(
    "list_conversion_trackers",
    {
      title: "List conversion trackers",
      description: "S2S conversion trackers of the account.",
      inputSchema: { status: z.enum(["active", "paused"]).optional() },
      annotations: READ,
    },
    (a) => run(() => api.get("/v1/conversion_trackers", a)),
  );

  server.registerTool(
    "get_conversion_tracker",
    {
      title: "Conversion tracker",
      description: "One conversion tracker with its postback settings.",
      inputSchema: { id: z.string().min(1) },
      annotations: READ,
    },
    (a) => run(() => api.get(`/v1/conversion_trackers/${enc(a.id)}`)),
  );

  server.registerTool(
    "list_conversion_events",
    {
      title: "Conversion events",
      description: "Conversion postbacks received by a tracker, newest first, paginated.",
      inputSchema: {
        id: z.string().min(1).describe("Conversion tracker ID"),
        page: z.number().int().min(1).optional(),
        per_page: z.number().int().min(1).max(100).optional().describe("Default 50, max 100"),
        visitor_id: z.string().optional(),
        event_type: z.enum(["install", "sale", "signup", "lead", "addr"]).optional(),
        status: z
          .enum(["accepted", "duplicate", "invalid_click", "foreign_click", "audience"])
          .optional()
          .describe(
            "accepted = counted conversion; foreign_click = click bought by another account; audience = event of an audience-only tracker (feeds retargeting audiences, not a conversion)",
          ),
      },
      annotations: READ,
    },
    (a) => {
      const { id: trackerId, ...query } = a;
      return run(() => api.get(`/v1/conversion_trackers/${enc(trackerId)}/events`, query));
    },
  );

  // ── Actions ─────────────────────────────────────────
  // Only reversible toggles and domain-list edits. Bid price and order
  // settings stay in the dashboard. Each one previews until confirm: true.

  server.registerTool(
    "set_buy_order_state",
    {
      title: "Start / pause buy order",
      description: [
        "Start (active) or pause (paused) a popunder buy order. Starting it resumes buying traffic and spending balance.",
        CONFIRM_NOTE,
        "The preview shows the order name, its current state and the new state.",
      ].join(" "),
      inputSchema: { id: id("Popunder buy order"), state: z.enum(["active", "paused"]), confirm },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (a) => {
      const path = `/v1/popunder/buy_orders/${enc(a.id)}`;
      if (!a.confirm) {
        return preview(async () => statePreview("set_buy_order_state", (await api.get(path)) as Record<string, unknown>, a.state, "order"));
      }
      return run(() => api.post(`${path}/${a.state === "active" ? "play" : "pause"}`));
    },
  );

  server.registerTool(
    "set_rtb_feed_state",
    {
      title: "Start / pause RTB feed",
      description: [
        "Start (active) or pause (paused) an RTB demand feed; bidding changes within ~10 seconds. Account managers are notified.",
        CONFIRM_NOTE,
        "The preview shows the feed name, its current state and the new state.",
      ].join(" "),
      inputSchema: { format, id: id("Feed"), state: z.enum(["active", "paused"]), confirm },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (a) => {
      const path = `/v1/${a.format}/rtb_feeds/${enc(a.id)}`;
      if (!a.confirm) {
        return preview(async () => statePreview("set_rtb_feed_state", (await api.get(path)) as Record<string, unknown>, a.state, "feed"));
      }
      return run(() => api.post(`${path}/${a.state === "active" ? "play" : "pause"}`));
    },
  );

  server.registerTool(
    "create_domain_filter",
    {
      title: "Create domain filter",
      description: [
        "Create a domain blacklist or whitelist. Invalid domain names are skipped and listed in `rejected_domains`. Attach it to an order in the dashboard.",
        ENTRIES_NOTE,
        CONFIRM_NOTE,
        "The preview shows the filter that would be created.",
      ].join(" "),
      inputSchema: {
        name: z.string().min(1),
        list_type: z.enum(["blacklist", "whitelist"]),
        domains: z.array(z.string()).optional().describe("Domain names, e.g. [\"example.com\"]"),
        domain_ids: domainIds,
        ips: z.array(z.string()).optional().describe("IP addresses or CIDR blocks"),
        confirm,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) => {
      const { confirm: confirmed, ...input } = a;
      if (!hasEntries(input)) return Promise.resolve(fail(ENTRIES_REQUIRED));
      if (!confirmed) return preview(() => createFilterPreview(input));
      return run(() => api.post("/v1/domain_filters", { domain_filter: compact(input) }));
    },
  );

  server.registerTool(
    "add_domains_to_filter",
    {
      title: "Add domains to filter",
      description: [
        "Append domains to a domain filter (max 15,000 per filter). Invalid domain names are skipped and listed in `rejected_domains`. Takes effect on every order using this filter.",
        ENTRIES_NOTE,
        CONFIRM_NOTE,
        "The preview shows the filter name, which domains and domain IDs are new or already present, and the size before and after.",
      ].join(" "),
      inputSchema: {
        id: z.string().min(1).describe("Domain filter ID"),
        domains: z.array(z.string()).optional().describe("Domain names"),
        domain_ids: domainIds,
        confirm,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (a) => {
      if (!hasEntries(a)) return Promise.resolve(fail(ENTRIES_REQUIRED));
      const path = `/v1/domain_filters/${enc(a.id)}`;
      if (!a.confirm) {
        return preview(async () => addDomainsPreview((await api.get(path)) as Record<string, unknown>, a.domains ?? [], a.domain_ids ?? []));
      }
      return run(() => api.post(`${path}/add_domains`, compact({ domains: a.domains, domain_ids: a.domain_ids })));
    },
  );

  server.registerTool(
    "remove_domains_from_filter",
    {
      title: "Remove domains from filter",
      description: [
        "Remove domains from a domain filter. Takes effect on every order using this filter.",
        ENTRIES_NOTE,
        "A domain added by its domain ID is removed by that ID only.",
        CONFIRM_NOTE,
        "The preview shows the filter name, which domains and domain IDs are present or not, and the size before and after.",
      ].join(" "),
      inputSchema: {
        id: z.string().min(1).describe("Domain filter ID"),
        domains: z.array(z.string()).optional().describe("Domain names"),
        domain_ids: domainIds,
        confirm,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (a) => {
      if (!hasEntries(a)) return Promise.resolve(fail(ENTRIES_REQUIRED));
      const path = `/v1/domain_filters/${enc(a.id)}`;
      if (!a.confirm) {
        return preview(async () => removeDomainsPreview((await api.get(path)) as Record<string, unknown>, a.domains ?? [], a.domain_ids ?? []));
      }
      return run(() => api.post(`${path}/remove_domains`, compact({ domains: a.domains, domain_ids: a.domain_ids })));
    },
  );
}
