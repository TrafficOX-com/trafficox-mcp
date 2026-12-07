import { describe, expect, it } from "vitest";
import { fitResponse } from "../src/shape.js";

const row = { hits: 123456, spent: 12.34, cpm: 0.1 };

describe("fitResponse", () => {
  it("wraps small responses in data without a truncated field", () => {
    const data = { US: row };
    expect(JSON.parse(fitResponse(data))).toEqual({ data });
  });

  it("cuts a keyed stats map and reports the cut next to data, not inside it", () => {
    const data = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`d${i}.com`, row]));
    const out = fitResponse(data, undefined, 2000);
    expect(out.length).toBeLessThanOrEqual(2000);
    const parsed = JSON.parse(out);
    expect(Object.keys(parsed).sort()).toEqual(["data", "truncated"]);
    expect(parsed.truncated.total).toBe(500);
    expect(parsed.truncated.shown).toBeGreaterThan(0);
    expect(Object.keys(parsed.data)).toHaveLength(parsed.truncated.shown);
    expect(Object.values(parsed.data).every((v) => JSON.stringify(v) === JSON.stringify(row))).toBe(true);
  });

  it("cuts arrays", () => {
    const out = JSON.parse(fitResponse(Array.from({ length: 500 }, () => row), undefined, 2000));
    expect(out.data.length).toBe(out.truncated.shown);
    expect(out.truncated.total).toBe(500);
  });

  it("cuts `data` arrays and keeps sibling fields like the cursor", () => {
    const data = { after: { sub_id_1: "zoo" }, data: Array.from({ length: 500 }, () => row) };
    const out = JSON.parse(fitResponse(data, undefined, 2000));
    expect(out.data.after).toEqual({ sub_id_1: "zoo" });
    expect(out.data.data.length).toBe(out.truncated.shown);
    expect(out.truncated.total).toBe(500);
  });

  it("cuts list `items` and keeps the paging fields", () => {
    const data = { items: Array.from({ length: 500 }, () => row), total: 500, page: 1, per_page: 500, pages: 1, counts_by_state: { active: 500 } };
    const out = JSON.parse(fitResponse(data, undefined, 2000));
    expect(out.data.items.length).toBe(out.truncated.shown);
    expect(out.truncated.total).toBe(500);
    expect(out.data).toMatchObject({ total: 500, page: 1, counts_by_state: { active: 500 } });
  });

  it("puts warnings next to data and omits the field when there are none", () => {
    const data = { US: row };
    expect(JSON.parse(fitResponse(data, ["names are missing"]))).toEqual({ data, warnings: ["names are missing"] });
    expect(JSON.parse(fitResponse(data, []))).toEqual({ data });
  });

  it("keeps the warnings when rows had to be cut", () => {
    const data = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`d${i}.com`, row]));
    const out = fitResponse(data, ["names are missing"], 2000);
    expect(out.length).toBeLessThanOrEqual(2000);
    const parsed = JSON.parse(out);
    expect(parsed.warnings).toEqual(["names are missing"]);
    expect(parsed.truncated.total).toBe(500);
  });

  it("keeps the warnings when the response cannot be split into rows", () => {
    const out = JSON.parse(fitResponse("x".repeat(3000), ["names are missing"], 2000));
    expect(out.data).toBe(null);
    expect(out.warnings).toEqual(["names are missing"]);
  });

  it("uses as many rows as fit", () => {
    const data = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`d${i}.com`, row]));
    const out = JSON.parse(fitResponse(data, undefined, 2000));
    const oneMore = JSON.stringify({
      data: Object.fromEntries(Object.entries(data).slice(0, out.truncated.shown + 1)),
      truncated: out.truncated,
    });
    expect(oneMore.length).toBeGreaterThan(2000);
  });
});
