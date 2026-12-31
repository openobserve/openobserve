// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/locales";
import config from "@/aws-exports";
import { gt } from "@/types/i18n";
import type {
  AutoObserveCoverage,
  AutoObserveCoverageRow,
  AutoObserveSuggestion,
} from "@/services/autoobserve";
import type { ScopeServiceRow } from "@/utils/alerts/starterScope";
import type { ServiceScope } from "./bulk/bulkTargets";

const api = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (...a: unknown[]) => api.fetch(...a),
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

const { toCoverageSource, toRequests, toSuggestionRows } = await import("../live/liveAdapter");
const { gapDraftScopes, gapGroupCopy, gapNoDataReview } = await import("./kindCopy");
const { forgetMatches, probeScopes } = await import("./targets/scopeMatch");
const { serviceFieldsOf } = await import("./bulk/bulkTargets");
const { cantBuildKinds } = await import("./coverageCta");
const { buildPrefill, scopeBlockOf } = await import("./bulk/useBulkReview");
const { baselineSql } = await import("@/utils/alerts/prefill/fromAutoObserve");
const { b64DecodeUnicode } = await import("@/utils/zincutils");

const NOW_MS = Date.UTC(2026, 10, 11, 7, 0);
const zone = { locale: "en-US", timeZone: "UTC" };
const ORG = "demo-org";
const SCHEMA = { names: ["_timestamp", "service_name", "level"], types: { level: "Utf8" } };

const NONE_CELLS = {
  errors: { state: "none", evidence: [], counts: {} },
  latency: { state: "none", evidence: [], counts: {} },
  absence: { state: "none", evidence: [], counts: {} },
};

const gap = (name: string): AutoObserveSuggestion => ({
  id: `gap-${name}`,
  org: ORG,
  analyzer: "coverage",
  kind: "coverage_gap",
  subject: { kind: "service", key_dims: { entity_id: `id-${name}`, service_name: name } },
  evidence: { service_name: name, cells: NONE_CELLS, traffic_per_hour: 10 },
  score: 1,
  confidence: "sufficient",
  status: "proposed",
  decided_score: null,
  on_accept: null,
});

const gapRow = (name: string, stream: string): AutoObserveCoverageRow => ({
  service_id: `id-${name}`,
  service_name: name,
  cluster: null,
  namespace: null,
  streams: [{ type: "logs", name: stream }],
  traffic_per_hour: 10,
  cells: NONE_CELLS as AutoObserveCoverageRow["cells"],
});

// The catalog lists batch_x1..x3 under batchjobs, yet each row there names svc-batch-xN.
const BATCH = { gap: gap("batchjobs"), row: gapRow("batchjobs", "batch_x1") };
const others = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    gap: gap(`svc-${i}`),
    row: gapRow(`svc-${i}`, `logs_${i}`),
  }));

const answerFromStreams = () =>
  api.fetch.mockImplementation((req: any, handlers: any) => {
    const sql = b64DecodeUnicode(req.queryReq.query.sql) ?? "";
    const blind = sql.includes(`'batchjobs'`);
    // The home page's probe asks one query per stream, a column per service (`m0`).
    const batch = sql.includes(" AS m0");
    const hits = batch
      ? [{ n: 1, m0: blind ? 0 : 1 }]
      : blind && sql.includes(" WHERE ")
        ? []
        : [{ n: 1 }];
    handlers.data(null, { type: "search_response_hits", content: { results: { hits } } });
    handlers.complete();
  });

const bulkRows = (
  cta: { target: { type: string; request?: { rows: { key: string }[] } } } | null,
) => (cta?.target.type === "bulk" ? cta.target.request!.rows.map((r) => r.key) : []);

const railOf = async (services: { gap: AutoObserveSuggestion; row: AutoObserveCoverageRow }[]) => {
  const gaps = services.map((s) => s.gap);
  const ctx = { rows: services.map((s) => s.row) };
  await probeScopes(ORG, gapDraftScopes(gt, gaps, ctx), async () => SCHEMA);
  return toRequests(gt, zone, gaps, NOW_MS, {
    ...ctx,
    allGaps: { suggestions: gaps, total: gaps.length },
  });
};

let enterprise: string;

beforeEach(() => {
  enterprise = config.isEnterprise;
  config.isEnterprise = "true";
  forgetMatches();
  api.fetch.mockReset();
  answerFromStreams();
});

afterEach(() => {
  config.isEnterprise = enterprise;
});

describe("the home cards never promise an alert that can't match its stream", () => {
  it("leaves the unmatched service's drafts out of the group card's list and count", async () => {
    const parts = (await railOf([BATCH, ...others(19)]))[0].insight;
    expect(parts.headline).toBe("Nothing watches 20 services");
    expect(bulkRows(parts.cta)).toHaveLength(38);
    expect(bulkRows(parts.cta).some((k) => k.startsWith("id-batchjobs:"))).toBe(false);
    expect(parts.note).toBe(
      "Opens a list of 38 alerts AutoObserve filled in. Nothing is saved until you click Add alerts.",
    );
  });

  it("offers no Add on the single card and says why, the same in All suggestions", async () => {
    const [first] = await railOf([BATCH]);
    expect(first.insight.cta?.action).toBe("openService");
    expect(String(first.insight.next)).toBe(
      "Latency needs traces first. No row in batch_x1 names batchjobs in 7 days, so an alert for it could never fire.",
    );
    const rows = toSuggestionRows(gt, zone, [BATCH.gap], NOW_MS, { rows: [BATCH.row] });
    expect(rows[0].insight.cta?.action).toBe("openService");
  });

  it("still offers the drafts before the check answers, as before", () => {
    const rows = toSuggestionRows(gt, zone, [BATCH.gap], NOW_MS, { rows: [BATCH.row] });
    expect(rows[0].insight.cta?.action).toBe("reviewAndAddAlerts");
  });
});

describe("a service on a shared stream is counted by its own name field", () => {
  const NEVER = "No row in default names omp in 7 days, so an alert for it could never fire.";
  // A week of rows in `default`, 5 an hour of them naming omp in app_name.
  const answerByField = () =>
    api.fetch.mockImplementation((req: any, handlers: any) => {
      const sql = b64DecodeUnicode(req.queryReq.query.sql) ?? "";
      const m0 = sql.includes(`"app_name" = 'omp'`) ? 5 * 168 : 0;
      const hits = [{ n: 100_000, m0 }];
      handlers.data(null, { type: "search_response_hits", content: { results: { hits } } });
      handlers.complete();
    });
  const fields = {
    names: ["_timestamp", "service_name", "app_name", "level"],
    types: {},
    firstAt: 1,
  };
  type Streams = Pick<ScopeServiceRow, "logs_streams" | "traces_streams">;
  const record = (field: string, streams: Streams): ScopeServiceRow => ({
    service_name: "omp",
    field_name_mapping: { service: field },
    ...streams,
  });
  const mapped = record("app_name", { logs_streams: ["default"] });

  it.each([
    ["its record's field", [mapped], fields, "It handles about 5 events an hour.", false],
    ["no record", [], fields, "It handles about 0 events an hour.", true],
    [
      "its record for the stream, when another names it on traces",
      [mapped, record("service_name", { traces_streams: ["default"] })],
      fields,
      "It handles about 5 events an hour.",
      false,
    ],
    [
      "either field of records that disagree on the stream",
      [mapped, record("service_name", { logs_streams: ["default"] })],
      fields,
      "It handles about 5 events an hour.",
      false,
    ],
    [
      "a field the stream lacks",
      [mapped],
      { ...fields, names: ["_timestamp", "service_name"] },
      "It handles about 0 events an hour.",
      true,
    ],
  ])("filters on %s", async (_case, records, schema, rate, never) => {
    answerByField();
    const omp = { gap: gap("omp"), row: gapRow("omp", "default") };
    const ctx = { rows: [omp.row], serviceFields: serviceFieldsOf(records) };
    await probeScopes(ORG, gapDraftScopes(gt, [omp.gap], ctx), async () => schema);
    const [card] = toRequests(gt, zone, [omp.gap], NOW_MS, ctx);
    expect(String(card.insight.why)).toContain(rate);
    expect(String(card.insight.next ?? "").includes(NEVER)).toBe(never);
  });

  it("offers and builds the same drafts everywhere when only its own field names the service", async () => {
    answerByField();
    const omp = { gap: gap("omp"), row: gapRow("omp", "default") };
    const [other] = others(1);
    const own = serviceFieldsOf([mapped]);
    const ctx = { rows: [omp.row, other.row], serviceFields: own };
    const only = { ...fields, names: SCHEMA.names.with(1, "app_name"), types: SCHEMA.types };
    await probeScopes(ORG, gapDraftScopes(gt, [omp.gap], ctx), async () => only);

    const [card] = toRequests(gt, zone, [omp.gap], NOW_MS, ctx);
    expect(bulkRows(card.insight.cta)).toEqual(["id-omp:errors", "id-omp:no_data"]);
    const data = { rows: ctx.rows, pass_at: null } as unknown as AutoObserveCoverage;
    const ready = { status: "ready" as const, retry: () => {} };
    const [drawer] = toCoverageSource(gt, data, ready, "en-US", NOW_MS, own).rows;
    expect([...(await cantBuildKinds(ORG, drawer, async () => only))]).toEqual([]);

    const review = gapNoDataReview(gt, ORG, ctx.rows, [omp.row], 10, own);
    if (review?.target.type !== "bulk") throw new Error("expected bulk");
    const [draft] = review.target.request.rows;
    const scope = { ...(draft.scope as ServiceScope), schema: only.names };
    expect(scopeBlockOf(scope, only.names)).toBeNull();
    const errorField = { name: "level", kind: "level" as const };
    for (const sql of [
      buildPrefill("no_data", { ...draft, scope })?.sql,
      baselineSql(scope, { kind: "errors", errorField }),
    ])
      expect(sql).toContain(`"app_name" = 'omp'`);

    // The probe counted 5 rows an hour naming omp; the other service has no count, so its evidence stands.
    const group = gapGroupCopy(gt, zone, [omp.gap, other.gap], ctx);
    expect(String(group.why)).toContain(
      `${5 + Number(other.gap.evidence.traffic_per_hour)} events`,
    );
  });
});

describe("the coverage drawer counts only drafts that match the stream", () => {
  it("rules out both drafts of the unmatched service", async () => {
    const cell = (stateKey: string) => ({
      state: stateKey === "covered" ? "watched" : "gap",
      engine: { stateKey, monitors: [] },
    });
    const row = {
      service: "batchjobs",
      stream: "batch_x1",
      cells: {},
      checks: { errors: cell("none"), latency: cell("covered"), absence: cell("none") },
      identity: {
        serviceId: "id-batchjobs",
        serviceName: "batchjobs",
        cluster: null,
        namespace: null,
        streams: [{ type: "logs", name: "batch_x1" }],
      },
    } as never;
    const cant = await cantBuildKinds(ORG, row, async () => SCHEMA);
    expect([...cant].sort()).toEqual(["errors", "no_data"]);
  });
});
