// Copyright 2026 OpenObserve Inc.

import { afterEach, describe, expect, it, vi } from "vitest";

import { queryClient } from "@/composables/query/queryClient";
import { ROOT_RULE_ID } from "@/views/Security/__fixtures__/sigmaFixtures";
import { runSql } from "@/composables/security/useSecurityStreamPlans";
import {
  RULE_COUNT_BATCH_BYTES,
  RULE_COUNT_BATCH_RULES,
  buildRuleCountSql,
  countRuleHits,
  ruleCountBatches,
  useSigmaRules,
} from "./useSigmaRules";

vi.mock("@/composables/security/useSecurityStreamPlans", () => ({ runSql: vi.fn() }));
vi.mock("@/services/securitySigma", async () =>
  (await import("@/views/Security/__fixtures__/sigmaFixtures")).mockSigmaService(),
);

afterEach(() => queryClient.clear());

const cloudtrail = { id: "aws_cloudtrail" } as never;

describe("useSigmaRules", () => {
  it("lists the server's compiled rules for the source with their catalog entries", async () => {
    const { rules, compileFor } = useSigmaRules();
    await compileFor("default", cloudtrail, ["eventname"]);
    expect(rules.value.map((r) => r.rule.key)).toContain(ROOT_RULE_ID);
    expect(rules.value.every((r) => r.count === null && r.compiled.runnable)).toBe(true);
  });

  it("clears the list without a source or columns", async () => {
    const { rules, compileFor } = useSigmaRules();
    await compileFor("default", cloudtrail, ["eventname"]);
    await compileFor("default", null, ["eventname"]);
    expect(rules.value).toEqual([]);
  });

  it("counts every rule in one conditional-aggregate query", () => {
    expect(buildRuleCountSql('a"b', ["x = 1", "y = 2"])).toBe(
      `SELECT SUM(CASE WHEN x = 1 THEN 1 ELSE 0 END) AS r0, SUM(CASE WHEN y = 2 THEN 1 ELSE 0 END) AS r1 FROM "a""b"`,
    );
  });
});

describe("rule count batches", () => {
  it("bounds each batch by bytes and rule count, and runs an oversized predicate alone", () => {
    const wheres = ["a".repeat(40), "b".repeat(40), "c".repeat(200), "d", "e", "f"];
    expect(ruleCountBatches(wheres, 100, 2)).toEqual([
      [0, 2],
      [2, 3],
      [3, 5],
      [5, 6],
    ]);
    expect(ruleCountBatches([])).toEqual([]);
  });

  it("counts 1,824 Sysmon-sized rules in bounded queries and keeps each count with its rule", async () => {
    const wheres = Array.from({ length: 1824 }, (_, i) => `"c" = '${"x".repeat(700)}${i}'`);
    wheres[7] = `"c" IN (${Array.from({ length: 20_000 }, (_, i) => `'v${i}'`).join(", ")})`;
    const sqls: string[] = [];
    vi.mocked(runSql).mockImplementation(async (_org, sql) => {
      sqls.push(sql);
      const n = (sql.match(/ AS r\d+/g) ?? []).length;
      const first = wheres.indexOf(sql.slice(sql.indexOf("WHEN ") + 5, sql.indexOf(" THEN")));
      const row = Object.fromEntries(Array.from({ length: n }, (_, i) => [`r${i}`, first + i]));
      return { hits: [row] } as never;
    });
    const counts = await countRuleHits("default", "sysmon", wheres, { start: 1, end: 2 }, "x = 1");
    expect(counts).toEqual(wheres.map((_, i) => i));
    expect(sqls.length).toBeGreaterThan(18);
    const oversized = sqls.filter((sql) => sql.length > RULE_COUNT_BATCH_BYTES + 8_192);
    expect(oversized).toHaveLength(1);
    expect((oversized[0].match(/ AS r\d+/g) ?? []).length).toBe(1);
    expect(
      sqls.every((sql) => (sql.match(/ AS r\d+/g) ?? []).length <= RULE_COUNT_BATCH_RULES),
    ).toBe(true);
    expect(sqls.every((sql) => sql.endsWith(" WHERE x = 1"))).toBe(true);
  });

  it("bounds a batch by the UTF-8 bytes of non-ASCII predicates", () => {
    const wide = "日".repeat(12_000);
    expect(ruleCountBatches([wide, wide])).toEqual([
      [0, 1],
      [1, 2],
    ]);
  });

  it("fails the count rather than read zero when a batch answered with part of the data", async () => {
    const wheres = Array.from({ length: 101 }, (_, i) => `a = ${i}`);
    vi.mocked(runSql)
      .mockResolvedValueOnce({ hits: [{ r0: 1 }], partial: false, functionError: "" })
      .mockResolvedValueOnce({ hits: [], partial: true, functionError: "" });
    await expect(countRuleHits("default", "s", wheres, { start: 1, end: 2 })).rejects.toThrow();
  });

  it("keeps the current stream's count when an earlier stream's partial answer arrives late", async () => {
    const lateA: ((value: unknown) => void)[] = [];
    vi.mocked(runSql).mockImplementation(((_org: string, sql: string) =>
      sql.includes('"stream_a"')
        ? new Promise((resolve) => lateA.push(resolve))
        : Promise.resolve({ hits: [{ r0: 42 }], partial: false, functionError: "" })) as never);
    const { rules, counting, error, compileFor, countHits } = useSigmaRules();
    await compileFor("default", cloudtrail, ["eventname"]);
    const range = { start: 1, end: 2 };
    const countA = countHits("default", "stream_a", range);
    await countHits("default", "stream_b", range);
    expect(rules.value.some((r) => r.count === 42)).toBe(true);
    lateA.forEach((answer) => answer({ hits: [], partial: true, functionError: "A timed out" }));
    await countA;
    expect(error.value).toBe("");
    expect(counting.value).toBe(false);
    expect(rules.value.some((r) => r.count === 42)).toBe(true);
    vi.mocked(runSql).mockReset();
  });

  it("fails the whole count when one batch fails", async () => {
    vi.mocked(runSql).mockRejectedValueOnce(new Error("boom"));
    await expect(countRuleHits("default", "s", ["a = 1"], { start: 1, end: 2 })).rejects.toThrow(
      "boom",
    );
  });
});
