// Copyright 2026 OpenObserve Inc.

// Rules are conditional aggregates, so one bounded batch reads the data once for all of its rules.

import { computed, ref, shallowRef } from "vue";

import { runSql } from "@/composables/security/useSecurityStreamPlans";
import { quoteIdent } from "@/utils/security/sql";
import { queryClient } from "@/composables/query/queryClient";
import { sigmaCatalogQuery, sigmaCompileQuery } from "@/services/securitySigma.queries";
import type { CatalogRule, CompiledSigma } from "@/services/securitySigma";
import type { SourceType } from "@/services/securitySources";

export interface ApplicableRule {
  rule: CatalogRule;
  compiled: CompiledSigma;
}

export interface RuleHit extends ApplicableRule {
  /** Matching rows in the window, or null when the counts have not been run. */
  count: number | null;
}

export interface SigmaRunRange {
  /** Microseconds since epoch, matching the search API. */
  start: number;
  end: number;
}

/** A Sysmon pack is ~1.4 MB of predicates, which one statement takes seconds to plan, so counts run in bounded batches. */
export const RULE_COUNT_BATCH_BYTES = 65_536;
export const RULE_COUNT_BATCH_RULES = 100;
const RULE_COUNT_LANES = 3;

/** Aliases are positional (`r0`, `r1`) because a free-text rule title would need escaping into an identifier. */
export function buildRuleCountSql(stream: string, wheres: string[]): string {
  const projections = wheres.map(
    (where, index) => `SUM(CASE WHEN ${where} THEN 1 ELSE 0 END) AS r${index}`,
  );
  return `SELECT ${projections.join(", ")} FROM ${quoteIdent(stream)}`;
}

/** Consecutive `[start, end)` runs of predicates within the byte and rule budgets; one over budget runs alone. */
export function ruleCountBatches(
  wheres: string[],
  maxBytes = RULE_COUNT_BATCH_BYTES,
  maxRules = RULE_COUNT_BATCH_RULES,
): [number, number][] {
  const batches: [number, number][] = [];
  const encoder = new TextEncoder();
  let start = 0;
  let bytes = 0;
  wheres.forEach((where, i) => {
    // The server's budget is UTF-8 bytes, which a JS string length undercounts outside ASCII.
    const size = encoder.encode(where).length;
    if (i > start && (bytes + size > maxBytes || i - start >= maxRules)) {
      batches.push([start, i]);
      start = i;
      bytes = 0;
    }
    bytes += size;
  });
  if (start < wheres.length) batches.push([start, wheres.length]);
  return batches;
}

/** Matching rows per predicate, in order; `filter` narrows every batch, and any failed or partial batch fails the count. */
export async function countRuleHits(
  orgId: string,
  stream: string,
  wheres: string[],
  range: SigmaRunRange,
  filter?: string,
): Promise<number[]> {
  const counts = new Array<number>(wheres.length).fill(0);
  const batches = ruleCountBatches(wheres);
  let next = 0;
  const lane = async () => {
    while (next < batches.length) {
      const [start, end] = batches[next++];
      const sql = buildRuleCountSql(stream, wheres.slice(start, end));
      const { hits, partial, functionError } = await runSql(
        orgId,
        filter ? `${sql} WHERE ${filter}` : sql,
        range.start,
        range.end,
        1,
      );
      // A batch that read part of the data would report a possible match as zero.
      if (partial || functionError) throw new Error(functionError);
      const row = hits[0] ?? {};
      for (let i = start; i < end; i++) {
        const value = Number(row[`r${i - start}`] ?? 0);
        counts[i] = Number.isFinite(value) ? value : 0;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RULE_COUNT_LANES, batches.length) }, lane));
  return counts;
}

export function useSigmaRules() {
  const rules = shallowRef<RuleHit[]>([]);
  const counting = ref(false);
  const error = ref("");

  let compileSeq = 0;
  /** Bumped by every count and compile, so a count that answers late never writes over a newer one. */
  let countSeq = 0;
  /** Compiles the shipped pack against a stream on the server; runnable and severe first. */
  async function compileFor(orgId: string, source: SourceType | null, fields: string[]) {
    error.value = "";
    countSeq++;
    counting.value = false;
    const seq = ++compileSeq;
    if (!orgId || !source || !fields.length) {
      rules.value = [];
      return;
    }
    try {
      const [catalog, result] = await Promise.all([
        queryClient.fetchQuery(sigmaCatalogQuery(orgId)),
        queryClient.fetchQuery(sigmaCompileQuery(orgId, { source_type: source.id, fields })),
      ]);
      if (seq !== compileSeq) return;
      const byKey = new Map(catalog.rules.map((rule) => [rule.key, rule]));
      rules.value = result.applicable.flatMap(({ key, compiled }) => {
        const rule = byKey.get(key);
        return rule ? [{ rule, compiled, count: null }] : [];
      });
    } catch (e: any) {
      if (seq !== compileSeq) return;
      rules.value = [];
      error.value = e?.response?.data?.message ?? e?.message ?? "Could not compile rules";
    }
  }

  async function countHits(orgId: string, stream: string, range: SigmaRunRange) {
    const runnable = rules.value.filter((entry) => entry.compiled.runnable);
    if (!orgId || !stream || !runnable.length) return;

    const seq = ++countSeq;
    counting.value = true;
    error.value = "";
    try {
      const hits = await countRuleHits(
        orgId,
        stream,
        runnable.map((entry) => entry.compiled.where),
        range,
      );
      if (seq !== countSeq) return;
      // Rebuilt rather than mutated so the shallowRef actually notifies.
      const counts = new Map<ApplicableRule, number>(
        runnable.map((entry, index) => [entry, hits[index]]),
      );
      rules.value = rules.value.map((entry) => ({
        ...entry,
        count: counts.has(entry) ? counts.get(entry)! : entry.count,
      }));
    } catch (e: any) {
      if (seq !== countSeq) return;
      // A failed count must not hide the rules themselves, which are still worth showing.
      error.value = e?.response?.data?.error || e?.message || "Could not evaluate rules";
    } finally {
      if (seq === countSeq) counting.value = false;
    }
  }

  const runnableCount = computed(() => rules.value.filter((r) => r.compiled.runnable).length);
  const firingCount = computed(() => rules.value.filter((r) => (r.count ?? 0) > 0).length);

  // Stable sort keeps the severity order on ties; never-run rules (-1) sort below silent ones.
  const ranked = computed(() => [...rules.value].sort((a, b) => (b.count ?? -1) - (a.count ?? -1)));

  return { rules, ranked, counting, error, runnableCount, firingCount, compileFor, countHits };
}
