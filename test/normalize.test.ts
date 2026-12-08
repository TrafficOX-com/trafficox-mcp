import { describe, expect, it } from "vitest";
import { isoDate, normalize } from "../src/normalize.js";

describe("isoDate", () => {
  it("converts daily and hourly API keys", () => {
    expect(isoDate("October 30, 2026")).toBe("2026-10-30");
    expect(isoDate("October 05, 2026")).toBe("2026-10-05");
    expect(isoDate("April 1, 2024")).toBe("2024-04-01");
    expect(isoDate("October 30, 2026 13:00")).toBe("2026-10-30T13:00:00Z");
  });

  it("leaves everything else alone", () => {
    expect(isoDate("US")).toBeNull();
    expect(isoDate("Smarch 30, 2026")).toBeNull();
    expect(isoDate("example.com")).toBeNull();
  });
});

describe("normalize", () => {
  it("rewrites date keys at every level, including sub breakdowns", () => {
    const out = normalize({ US: { hits: 5, sub: { "October 30, 2026": { hits: 5 } } } });
    expect(out).toEqual({ US: { hits: 5, sub: { "2026-10-30": { hits: 5 } } } });
  });

  it("drops empty rows from date-keyed maps so an empty period is {}", () => {
    expect(
      normalize({
        "October 30, 2026": { hits: 0, spent: 0, cpm: 0, sub: {} },
        "October 31, 2026": { hits: 0, spent: 0, cpm: null },
      }),
    ).toEqual({});
  });

  it("treats null metrics as no data", () => {
    expect(normalize({ "October 30, 2026": { hits: 0, conversion_rate: null } })).toEqual({});
  });

  it("keeps rows that have any data", () => {
    const out = normalize({ "October 30, 2026": { hits: 0, conversions: 1 } });
    expect(out).toEqual({ "2026-10-30": { hits: 0, conversions: 1 } });
  });

  it("drops empty sub rows of a day/hour breakdown", () => {
    const out = normalize({ US: { hits: 3, sub: { "October 30, 2026": { hits: 3 }, "October 31, 2026": { hits: 0 } } } });
    expect(out).toEqual({ US: { hits: 3, sub: { "2026-10-30": { hits: 3 } } } });
  });

  it("does not let a domain id keep an empty day alive", () => {
    const out = normalize({
      "October 30, 2026": { hits: 0, sub: { "a.com": { hits: 0, domain_id_numeric: 100123 } } },
      "October 31, 2026": { hits: 1, sub: { "a.com": { hits: 1, domain_id_numeric: 100123 } } },
    });
    expect(out).toEqual({ "2026-10-31": { hits: 1, sub: { "a.com": { hits: 1, domain_id_numeric: 100123 } } } });
  });

  it("does not let an order id keep an empty day alive", () => {
    const out = normalize({
      "October 30, 2026": { hits: 0, sub: { abc: { hits: 0, id_numeric: 111082, name: "Campaign" } } },
    });
    expect(out).toEqual({});
  });

  it("does not drop zero rows from non-date maps", () => {
    expect(normalize({ US: { hits: 0 } })).toEqual({ US: { hits: 0 } });
  });

  it("normalizes balance_stats day lists and summary", () => {
    const out = normalize({
      data: [
        { date: "October 30, 2026", earned: 202.0200000001, spent: 0 },
        { date: "October 31, 2026", earned: 0, spent: 0 },
      ],
      summary: { earned: 202.02, spent: 0, current_balance: 2487.6403600000003 },
    });
    expect(out).toEqual({
      data: [{ date: "2026-10-30", earned: 202.02, spent: 0 }],
      summary: { earned: 202.02, spent: 0, current_balance: 2487.64 },
    });
  });

  it("rounds money to cents and unit prices to 4 decimals", () => {
    expect(
      normalize({
        spent: 476.271269872,
        earned: 1.005,
        profit: -0.123456,
        conversion_revenue: 2.499999,
        balance: 2487.6403600000003,
        payout_usd: 0.02512345,
        cpm: 1.29812345,
        cpc: 0.004123456,
        cost_per_conversion: 0.551234,
        cost_per_click: 0.00012345,
        winrate: 12.123456,
      }),
    ).toEqual({
      spent: 476.27,
      earned: 1.01,
      profit: -0.12,
      conversion_revenue: 2.5,
      balance: 2487.64,
      payout_usd: 0.0251,
      cpm: 1.2981,
      cpc: 0.0041,
      cost_per_conversion: 0.5512,
      cost_per_click: 0.0001,
      winrate: 12.123456,
    });
  });

  it("keeps a null payout (no payout) but rounds a present one", () => {
    expect(normalize({ events: [{ payout_usd: null }, { payout_usd: 0.025 }] })).toEqual({
      events: [{ payout_usd: null }, { payout_usd: 0.025 }],
    });
  });

  it("turns null unit prices into 0", () => {
    expect(normalize({ US: { sold: 0, earned: 1, cpm: null, cpc: null } })).toEqual({
      US: { sold: 0, earned: 1, cpm: 0, cpc: 0 },
    });
  });

  it("leaves ids, names and plain arrays untouched", () => {
    const orders = [{ id: "6571", id_numeric: 105002, name: "Test", bid_price: 1.5, state: "active" }];
    expect(normalize(orders)).toEqual(orders);
    expect(normalize(["a.com", "b.com"])).toEqual(["a.com", "b.com"]);
  });

  it("passes a banner sell order through untouched (min_price is not a unit price to round)", () => {
    const order = {
      id: "6571",
      id_numeric: 105010,
      name: "Banner site",
      state: "active",
      format: "banner",
      min_price: 0.123456,
      banner_size: "300x250",
      script_code: "<script src=\"//cdn.example/b.js\"></script>",
    };
    expect(normalize(order)).toEqual(order);
    expect(normalize([order])).toEqual([order]);
  });

  describe("banner sell rows (impressions nested, no sticker-only fields)", () => {
    // Shape of Api::SellBannerService#row_for_banner.
    const row = (o: Partial<{ total: number; sold: number; sent_back: number; unique: number; earned: number; cpm: number; clicks: number; cpc: number; ctr: number }> = {}) => ({
      impressions: { total: o.total ?? 0, sold: o.sold ?? 0, sent_back: o.sent_back ?? 0 },
      unique: o.unique ?? 0,
      earned: o.earned ?? 0,
      cpm: o.cpm ?? 0,
      clicks: o.clicks ?? 0,
      cpc: o.cpc ?? 0,
      ctr: o.ctr ?? 0,
    });

    it("keeps a real row, rounds its money and prices, and drops an all-zero day", () => {
      const out = normalize({
        "December 07, 2026": row({ total: 3000, sold: 2400, sent_back: 600, unique: 2100, earned: 9.876543, cpm: 4.115226, clicks: 36, cpc: 0.274348, ctr: 0.012 }),
        "December 08, 2026": row(),
      });
      expect(out).toEqual({
        "2026-12-07": {
          impressions: { total: 3000, sold: 2400, sent_back: 600 },
          unique: 2100,
          earned: 9.88,
          cpm: 4.1152,
          clicks: 36,
          cpc: 0.2743,
          ctr: 0.012,
        },
      });
    });

    it("treats a day as empty when only its identifiers and nested zero rows remain", () => {
      // group_by=day, subdimension=source_domain: sub rows carry domain_id_numeric.
      const quiet = { ...row(), sub: { "a.com": { ...row(), domain_id_numeric: 5 } } };
      expect(normalize({ "December 08, 2026": quiet })).toEqual({});
    });

    it("keeps a day that had clicks but no impressions", () => {
      expect(normalize({ "December 08, 2026": row({ clicks: 1 }) })).toEqual({ "2026-12-08": row({ clicks: 1 }) });
    });

    it("drops zero days from the sub breakdown of a per-order row and keeps its name", () => {
      const out = normalize({
        aa11: {
          ...row({ total: 10, sold: 5, earned: 0.01, cpm: 2, clicks: 1, cpc: 0.01, ctr: 0.1 }),
          id_numeric: 105010,
          name: "Banner site",
          sub: { "December 07, 2026": row({ total: 10, sold: 5, earned: 0.01, cpm: 2, clicks: 1, cpc: 0.01, ctr: 0.1 }), "December 08, 2026": row() },
        },
      }) as Record<string, Record<string, unknown>>;
      expect(Object.keys(out.aa11.sub as object)).toEqual(["2026-12-07"]);
      expect(out.aa11).toMatchObject({ id_numeric: 105010, name: "Banner site", impressions: { total: 10, sold: 5, sent_back: 0 } });
      // Nothing sticker-only is invented for banner.
      for (const key of ["by_format", "skim_sold", "popunder_sold", "desktop", "mobile", "alternative", "blocked", "ad_clicks"]) {
        expect(out.aa11).not.toHaveProperty(key);
      }
    });
  });
});

