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

import { describe, expect, it } from "vitest";

import type { ChatMessage, ContentBlock } from "@/ts/interfaces/chat";
import { parseChatDetail } from "@/services/assistant";
import { raw } from "@/types/i18n";
import { explorerOf } from "@/utils/assistant/explorerRoutes";

import {
  boundedChartSeries,
  boundedQuery,
  answerQueriesAllEmpty,
  boundedFindings,
  boundedResult,
  boundedRow,
  chipOpenQuery,
  claimNumbers,
  fenceQuery,
  footerUsage,
  manualRouteOf,
  MAX_CHART_POINTS,
  promptRange,
  queryCount,
  stepsOf,
  toolLinksOf,
  turnAnnotationKey,
  windowsOf,
} from "./evidence";
import type { ContextChip } from "./context/types";
import { WALKTHROUGH_PREVIEWS_EXPECTED } from "./__fixtures__/projectionGoldens";
import { projectRecord } from "./record";

const US = 1000;
const FROM = 1_760_000_000_000;
const TO = 1_760_000_900_000;
const SQL = 'SELECT service_name, count(*) FROM "default" GROUP BY service_name';

const answer = (blocks: ContentBlock[]): ChatMessage => ({
  role: "assistant",
  content: raw(""),
  contentBlocks: blocks,
});

// The `complete` harness turn: list, schema, query, as the typed reducer leaves them.
const steps: ContentBlock[] = [
  {
    type: "tool_call",
    tool: "StreamList",
    call_id: "call_1",
    stepState: "done",
    summary: "Found 3 log streams" as any,
  },
  {
    type: "tool_call",
    tool: "StreamSchema",
    call_id: "call_2",
    stepState: "done",
    context: { stream_name: "default" },
    summary: "11 fields" as any,
  },
  {
    type: "tool_call",
    tool: "SearchSQL",
    call_id: "call_3",
    stepState: "done",
    context: { stream_name: "default", sql: SQL },
    callArgs: {
      stream_name: "default",
      stream_type: "logs",
      sql: SQL,
      start_time: FROM * US,
      end_time: TO * US,
    },
    summary: { count: 4, took: 380 } as any,
    result: { hits: [{ service_name: "checkout" }], total: 4 },
  },
];

describe("stepsOf", () => {
  it("reads kind, target, counts, range and duration from structured fields", () => {
    const facts = stepsOf(answer(steps), "acme");
    expect(facts.map((step) => [step.kind, step.target, step.count, step.rows])).toEqual([
      ["stream_list", null, 3, null],
      ["schema", "default", 11, null],
      ["query", "default", null, 4],
    ]);
    expect(facts[2]).toMatchObject({
      n: 3,
      range: { from: FROM, to: TO },
      tookMs: 380,
      query: { language: "sql", text: SQL, stream: "default", streamType: "logs", org: "acme" },
    });
  });

  it("reads a latest-traces step as a query with its row count and timing", () => {
    const [step] = stepsOf(
      answer([
        {
          type: "tool_call",
          tool: "GetLatestTraces",
          call_id: "t1",
          stepState: "done",
          result: { items: [{ trace_id: "a" }], total: 42, took: 7 },
        },
      ]),
      "acme",
    );
    expect([step.kind, step.rows, step.tookMs]).toEqual(["traces", 42, 7]);
  });

  it("never shows a step without its result as done; a stored one reads interrupted", () => {
    const facts = stepsOf(answer([{ type: "tool_call", tool: "SearchSQL", call_id: "c" }]), "acme");
    expect(facts[0].state).toBe("interrupted");
  });

  it("masks a percent-encoded signature parameter echoed in a step error", () => {
    const [step] = stepsOf(
      answer([
        {
          type: "tool_call",
          tool: "SearchSQL",
          call_id: "e1",
          stepState: "failed",
          resultMessage: "fetch https://b.example.com/o?X%2DAmz%2DSignature=deadbeef1&a=1 failed",
        },
      ]),
      "acme",
    );
    expect(step.error).toBe(
      "fetch https://b.example.com/o?X%2DAmz%2DSignature=[redacted]&a=1 failed",
    );
  });

  it("keeps a failed step's whole error body for its open row and its sentence for the title", () => {
    const body = '{"code":10002,"message":"Service unavailable","trace_id":"4bf92f3577b34da6"}';
    const [step] = stepsOf(
      answer([
        {
          type: "tool_call",
          tool: "SearchSQL",
          call_id: "e2",
          stepState: "failed",
          resultMessage: `Error 503: ${body} token=hunter22`,
        },
      ]),
      "acme",
    );
    expect(step.error).toBe(`Error 503: ${body} token=[redacted]`);
    expect(step.errorLine).toBe(`${body} token=[redacted]`);
    const [plain] = stepsOf(
      answer([
        {
          type: "tool_call",
          tool: "SearchSQL",
          call_id: "e3",
          stepState: "failed",
          resultMessage: `Error 503: ${body}`,
        },
      ]),
      "acme",
    );
    expect(plain.errorLine).toBe("Service unavailable");
  });

  it("keeps a policy refusal out of the trail; it renders as its notice", () => {
    const facts = stepsOf(
      answer([
        {
          type: "tool_call",
          tool: "o2_UpdateAlert",
          stepState: "failed",
          errorType: "permission_denied_tool",
        },
      ]),
      "acme",
    );
    expect(facts).toEqual([]);
  });

  it("prefers a typed query frame over the call arguments", () => {
    const facts = stepsOf(
      answer([{ ...steps[2], query: { language: "sql", text: "SELECT 2", stream: "other" } }]),
      "acme",
    );
    expect(facts[0].query).toMatchObject({ text: "SELECT 2", stream: "other" });
  });
});

describe("windowsOf / queryCount", () => {
  it("lists each evaluated range once and counts the queries that ran", () => {
    const facts = stepsOf(answer([...steps, { ...steps[2], call_id: "call_4" }]), "acme");
    expect(windowsOf(facts)).toHaveLength(1);
    expect(queryCount(facts)).toBe(2);
  });
});

describe("answerQueriesAllEmpty", () => {
  const empty = { ...steps[2], summary: { count: 0 } as any, result: { hits: [], total: 0 } };
  const isEmpty = (blocks: ContentBlock[]) => answerQueriesAllEmpty(answer(blocks), "acme");

  it("is true only when every query ran and reported zero rows", () => {
    expect(isEmpty([steps[0], empty])).toBe(true);
    expect(isEmpty([empty, steps[2]])).toBe(false);
    expect(isEmpty([steps[0], steps[1]])).toBe(false);
    expect(isEmpty([{ ...empty, stepState: "failed" }])).toBe(false);
  });

  it("never reads an unknown count as empty", () => {
    expect(isEmpty([{ ...steps[2], summary: "ran" as any, result: undefined }])).toBe(false);
  });

  it("is false when another query was denied by policy, though the trail hides that call", () => {
    const denied = { ...steps[2], call_id: "call_9", errorType: "permission_denied_tool" };
    expect(stepsOf(answer([empty, denied]), "acme")).toHaveLength(1);
    expect(isEmpty([empty, denied])).toBe(false);
    expect(isEmpty([empty, { ...denied, errorType: "data_level_blocked" }])).toBe(false);
  });
});

describe("fenceQuery", () => {
  const facts = stepsOf(answer(steps), "acme");

  it("links an exact match to its step and takes the step's range", () => {
    expect(fenceQuery(SQL, "sql", facts, "acme", null)).toMatchObject({
      rangeSource: "step",
      sourceStep: { callId: "call_3" },
      query: { stream: "default", from: FROM, to: TO },
    });
  });

  it("takes the turn's window on the same stream without claiming the step", () => {
    const fence = fenceQuery('SELECT * FROM "default" LIMIT 5', "sql", facts, "acme", null);
    expect(fence).toMatchObject({ rangeSource: "turn", sourceStep: null, query: { from: FROM } });
  });

  it("falls back to the page's range for a fence no step explains", () => {
    const page = { from: 1, to: 2 };
    expect(fenceQuery("up", "promql", facts, "acme", page)).toMatchObject({
      rangeSource: "page",
      query: { language: "promql", streamType: "metrics", from: 1, to: 2 },
    });
  });

  it("is not a query for other languages", () => {
    expect(fenceQuery("ls", "bash", facts, "acme", null)).toBeNull();
  });
});

describe("claimNumbers", () => {
  it("numbers by distinct call_id in order of first citation", () => {
    expect([...claimNumbers(["call_3", "call_1", "call_3"])]).toEqual([
      ["call_3", 1],
      ["call_1", 2],
    ]);
  });
});

describe("bounded payloads (untrusted data is capped)", () => {
  it("keeps 10 hit rows of 20 columns and 500 characters", () => {
    const hits = Array.from({ length: 30 }, () =>
      Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, "x".repeat(900)])),
    );
    const result = boundedResult({ hits, total: 2341, took: 12 })!;
    expect(result.hits).toHaveLength(10);
    expect(Object.keys(result.hits![0])).toHaveLength(20);
    expect(result.hits![0].f0).toHaveLength(500);
    expect(result).toMatchObject({ total: 2341, took: 12 });
  });

  it("keeps a list preview's 10 items in its column order, and 12 fields of an object", () => {
    const items = Array.from({ length: 15 }, (_, i) => ({ name: `s${i}`, n: i, x: { y: 1 } }));
    const list = boundedResult({ columns: ["name", "n", 3], items, total: 42 })!;
    expect(list.columns).toEqual(["name", "n"]);
    expect(list.items).toHaveLength(10);
    expect(list.items![2]).toEqual({ name: "s2", n: "2", x: '{"y":1}' });
    expect(list.total).toBe(42);
    const fields = Array.from({ length: 20 }, (_, i) => [`k${i}`, i % 2 ? true : "v".repeat(900)]);
    const object = boundedResult({ fields: [...fields, "bad", [1, 2]] })!;
    expect(object.fields).toHaveLength(12);
    expect(object.fields![0]).toEqual(["k0", "v".repeat(500)]);
    expect(object.fields![1]).toEqual(["k1", "true"]);
  });

  it("serialises objects in a row as text, never as markup", () => {
    expect(boundedRow({ a: { b: "<img>" }, n: 3 })).toEqual({ a: '{"b":"<img>"}', n: "3" });
  });

  it("refuses a findings payload without likely_cause and confidence", () => {
    expect(boundedFindings({ evidence: [] })).toBeNull();
    expect(
      boundedFindings({
        likely_cause: "pool",
        confidence: "inconclusive",
        evidence: [
          { text: "x", kind: "verified", call_id: "c" },
          { text: 1, kind: "verified" },
        ],
        ruled_out: ["deploy", 3],
        unknowns: [],
        next_steps: [],
      }),
    ).toMatchObject({
      confidence: "inconclusive",
      evidence: [{ callId: "c" }],
      ruledOut: ["deploy"],
    });
  });

  it("reads only the credit count of a usage, and only when the server counts one", () => {
    expect(footerUsage({ total_tokens: 18954, llm_calls: 3 })).toBeUndefined();
    expect(footerUsage({ credits: 2, total_tokens: 18954 })).toEqual({ credits: 2 });
    expect(footerUsage({ credits: 0 })).toEqual({ credits: 0 });
    expect(footerUsage(undefined)).toBeUndefined();
  });
});

describe("manualRouteOf", () => {
  it("takes the turn's last query and the prompt's window when the step has none", () => {
    const prompt: ChatMessage = {
      role: "user",
      content: raw("q"),
      chips: [
        {
          id: "t",
          kind: "time",
          label: raw("Time"),
          ref: { type: "time", org: "acme", from: 5, to: 9 },
          sizeBytes: 0,
          provenance: "page",
          sent: "whitelist",
        },
      ],
    };
    const failed = answer([
      {
        type: "tool_call",
        tool: "SearchSQL",
        call_id: "e",
        success: false,
        stepState: "failed",
        context: { sql: SQL },
      },
    ]);
    expect(manualRouteOf(failed, promptRange(prompt), "acme")).toMatchObject({
      text: SQL,
      stream: "default",
      from: 5,
      to: 9,
    });
  });

  it("opens a SQL query over a traces stream in Traces, by the stream type its call names", () => {
    const traced = answer([
      {
        type: "tool_call",
        tool: "SearchSQL",
        call_id: "t",
        stepState: "done",
        context: { type: "traces", sql: SQL },
      },
    ]);
    const [step] = stepsOf(traced, "acme");
    expect(step.query?.streamType).toBe("traces");
    const fence = fenceQuery(SQL, "sql", [step], "acme", null);
    expect(explorerOf(fence!.query)).toBe("traces");
  });

  it("reads the prompt's time chip, then the window it was sent with, then the stored one", () => {
    const bare: ChatMessage = { role: "user", content: raw("q") };
    expect(promptRange(bare)).toBeNull();
    expect(promptRange(bare, { from: 1, to: 2 })).toEqual({ from: 1, to: 2 });
    expect(promptRange({ ...bare, sentWindow: { from: 3, to: 4 } }, { from: 1, to: 2 })).toEqual({
      from: 3,
      to: 4,
    });
  });

  it("keys each turn's window apart", () => {
    expect(turnAnnotationKey("t1", "window")).not.toBe(turnAnnotationKey("t2", "window"));
  });

  it("is null without any query", () => {
    expect(manualRouteOf(answer([]), null, "acme")).toBeNull();
  });
});

describe("toolLinksOf / chipOpenQuery", () => {
  it("offers routes from first-party tools only, never a search", () => {
    const nav = {
      resource_type: "dashboard",
      action: "navigate_direct" as const,
      label: raw("x"),
      target: { dashboard_id: "d" },
    };
    const message = answer([
      { type: "tool_call", tool: "createDashboard", stepState: "done", navigationAction: nav },
      {
        type: "tool_call",
        tool: "mcp__x__createDashboard",
        stepState: "done",
        navigationAction: nav,
      },
      {
        type: "tool_call",
        tool: "SearchSQL",
        stepState: "done",
        navigationAction: { ...nav, action: "load_query" },
      },
    ]);
    expect(toolLinksOf(message)).toHaveLength(1);
  });

  it("offers no card for a read, nor for a write whose object has no page", () => {
    const step = (tool: string, resource_type: string, target: Record<string, unknown>) => ({
      type: "tool_call" as const,
      tool,
      stepState: "done" as const,
      navigationAction: {
        resource_type,
        action: "navigate_direct" as const,
        label: raw("x"),
        target,
      },
    });
    const message = answer([
      step("GetAlert", "alert", { alert_id: "a1", folder: "default" }),
      step("GetFolder", "folder", { folder_id: "f1" }),
      step("UpdateFolder", "folder", { folder_id: "f1" }),
      step("UpdateAlert", "alert", { alert_id: "a1", folder: "default" }),
    ]);
    expect(toolLinksOf(message).map((action) => action.resource_type)).toEqual(["alert"]);
    expect(stepsOf(message, "acme").map((row) => !!row.link)).toEqual([true, true, true, true]);
  });

  it("drops a tool link to the object a navigation frame in the answer already links", () => {
    const nav = {
      resource_type: "dashboard",
      action: "navigate_direct" as const,
      label: raw("x"),
      target: { dashboard_id: "d1", folder: "default" },
    };
    const frameLink = (id: string) => ({
      type: "link" as const,
      link: {
        resourceType: "dashboard",
        action: "navigate_direct",
        target: { dashboard_id: id, folder: "f1", name: "Checkout" },
      },
    });
    const step = {
      type: "tool_call" as const,
      tool: "CreateDashboard",
      stepState: "done" as const,
      navigationAction: nav,
    };
    expect(toolLinksOf(answer([step, frameLink("d1")]))).toEqual([]);
    expect(toolLinksOf(answer([step, frameLink("d2")]))).toEqual([nav]);
  });

  it("opens a row chip on its stream one minute either side of the row", () => {
    const query = chipOpenQuery(
      {
        id: "r",
        kind: "log_row",
        label: raw("Row"),
        ref: { type: "log_row", org: "acme", stream: "default" },
        data: { _timestamp: FROM * US },
        sizeBytes: 1,
        provenance: "door",
        sent: "serialized",
      },
      "acme",
    );
    expect(query).toMatchObject({ stream: "default", from: FROM - 60_000, to: FROM + 60_000 });
  });
});

describe("chipOpenQuery on a metrics stream", () => {
  const chip = (data: string): ContextChip => ({
    id: "q",
    kind: "query",
    label: raw("Query"),
    ref: {
      type: "query",
      org: "default",
      stream: "ta_persona_container_memory_working_set_bytes",
      streamType: "metrics",
    },
    data,
    sizeBytes: data.length,
    provenance: "page",
    sent: "whitelist",
  });

  it("opens a SQL query chip in the SQL editor, and PromQL as PromQL", () => {
    const sql =
      "SELECT pod, AVG(value) FROM ta_persona_container_memory_working_set_bytes GROUP BY pod";
    expect(chipOpenQuery(chip(sql), "default")).toMatchObject({ language: "sql", text: sql });
    expect(chipOpenQuery(chip("avg by (pod) (up)"), "default")?.language).toBe("promql");
  });
});

describe("a reloaded answer's query cards keep the window the agent ran", () => {
  const SQL =
    "SELECT _timestamp, service FROM ta_logs WHERE http_status >= 500 ORDER BY _timestamp DESC LIMIT 10";
  const search = (id: string, start: number, end: number) => [
    {
      type: "tool_call",
      tool: "SearchSQL",
      message: "Querying logs",
      context: {
        type: "logs",
        request_body: { query: { sql: SQL, start_time: start, end_time: end, size: 10 } },
        sql: SQL,
      },
      call_id: id,
    },
    { type: "tool_result", tool: "SearchSQL", success: true, message: "ok", call_id: id },
  ];
  // Stored turns as `GET /ai/chats/{sid}` returned them for chat 01a1c000 (times shifted).
  const answerOf = (frames: unknown[]) => {
    const detail = parseChatDetail({
      session_id: "s1",
      title: "t",
      created_at: 1,
      updated_at: 1,
      last_committed_seq: 9,
      turns: [
        {
          turn_id: "t1",
          user: { text: "q" },
          frames: [...frames, { type: "complete" }],
          status: "completed",
        },
      ],
    });
    return projectRecord(detail.turns ?? [], "owner", { timezone: "UTC", scrubModels: false })[1];
  };

  it("reads a PrometheusRangeQuery step's ISO window, so the PromQL card and its chart come back", () => {
    const promql = "avg by (service) (ta_p95_ms)";
    const answer = answerOf([
      {
        type: "tool_call",
        tool: "PrometheusRangeQuery",
        message: "Analyzing metrics",
        context: {
          query: promql,
          start: "2026-11-09T10:10:51.794Z",
          end: "2026-11-09T11:10:51.794Z",
          step: "1m",
        },
        call_id: "p1",
      },
      {
        type: "tool_result",
        tool: "PrometheusRangeQuery",
        success: true,
        message: "ok",
        call_id: "p1",
      },
    ]);
    const steps = stepsOf(answer, "default");
    expect(steps[0]).toMatchObject({ kind: "promql", state: "done" });
    const from = Date.parse("2026-11-09T10:10:51.794Z");
    const to = Date.parse("2026-11-09T11:10:51.794Z");
    expect(fenceQuery(promql, "promql", steps, "default", null)?.query).toMatchObject({ from, to });
  });

  it.each([
    ["strings", "1794236722.638", "1794240322.638"],
    ["numbers", 1_794_236_722.638, 1_794_240_322.638],
    ["ms", 1_794_236_722_638, 1_794_240_322_638],
    ["µs", 1_794_236_722_638_000, 1_794_240_322_638_000],
    ["µs strings", "1794236722638000", "1794240322638000"],
    ["ns", 1_794_236_722_638_000_000, 1_794_240_322_638_000_000],
    ["ISO", "2026-11-09T15:05:22.638Z", "2026-11-09T16:05:22.638Z"],
  ])(
    "reads a PrometheusRangeQuery window the model sent as %s as the same instant",
    (_, start, end) => {
      const promql = "avg by (service) (ta_conversation3_p95_latency_ms)";
      const args = { query: promql, start, end, step: "1m" };
      const answer = answerOf([
        {
          type: "tool_call",
          tool: "PrometheusRangeQuery",
          message: "Analyzing metrics",
          context: args,
          call_id: "p1",
        },
        {
          type: "tool_result",
          tool: "PrometheusRangeQuery",
          success: true,
          message: "PrometheusRangeQuery completed successfully",
          call_args: args,
          call_id: "p1",
        },
      ]);
      const steps = stepsOf(answer, "default");
      expect(steps[0].range).toEqual({ from: 1_794_236_722_638, to: 1_794_240_322_638 });
      expect(fenceQuery(promql, "promql", steps, "default", null)?.query).toMatchObject({
        from: 1_794_236_722_638,
        to: 1_794_240_322_638,
      });
    },
  );

  it("keeps a typed query frame's time_range as sent, since that contract is already ms", () => {
    const frame = { type: "query", language: "promql", text: "up", time_range: { from: 1, to: 2 } };
    expect(boundedQuery(frame)).toMatchObject({ from: 1, to: 2 });
    const door = { from: 1_794_240_205_000, to: 1_794_241_105_000 };
    expect(boundedQuery({ ...frame, time_range: door })).toMatchObject(door);
  });

  it("takes the agent's last run of a query, which its answer reports, over an earlier narrower one", () => {
    const answer = answerOf([
      ...search("c1", 1_794_221_721_614_000, 1_794_222_621_614_000),
      ...search("c2", 1_794_136_221_614_000, 1_794_222_621_614_000),
    ]);
    const fence = fenceQuery(SQL, "sql", stepsOf(answer, "default"), "default", null);
    expect(fence?.query).toMatchObject({ from: 1_794_136_221_614, to: 1_794_222_621_614 });
    expect(fence?.rangeSource).toBe("step");
  });
});

describe("boundedChartSeries: non-measure columns", () => {
  const us = 1_794_136_221_614_000;
  const line = (name: string, ys: number[]) => ({
    name,
    points: ys.map((y, i) => [us + i * 60_000_000, y]),
  });

  it("drops time-like and epoch-valued lines and keeps duration", () => {
    const chart = boundedChartSeries({
      x_unit: "us",
      series: [
        line("start_time", [us, us + 5]),
        line("end_time", [us + 9, us + 11]),
        line("trace_id", [1, 2]),
        line("duration", [120, 480]),
      ],
    });
    expect(chart?.series.map((s) => s.name)).toEqual(["duration"]);
    expect(Math.max(...chart!.series.flatMap((s) => s.points.map((p) => p[1])))).toBeLessThan(1e9);
  });

  it("keeps a long series' whole range under the point cap, its first burst included", () => {
    const ys = Array.from({ length: 270 }, (_, i) => (i >= 10 && i < 25 ? 950 : 420));
    const points = boundedChartSeries({ x_unit: "us", series: [line("mem", ys)] })!.series[0]
      .points;
    expect(points.length).toBeLessThanOrEqual(MAX_CHART_POINTS);
    expect(points[0][0]).toBe(us);
    expect(points.at(-1)![0]).toBe(us + 269 * 60_000_000);
    expect(points.some(([, y]) => y === 950)).toBe(true);
  });

  it("keeps a one-point spike in a long series", () => {
    const ys = Array.from({ length: 1000 }, (_, i) => (i === 990 ? 1000 : 10));
    const points = boundedChartSeries({ x_unit: "us", series: [line("cpu", ys)] })!.series[0]
      .points;
    expect(points.length).toBeLessThanOrEqual(MAX_CHART_POINTS);
    expect(points.some(([x, y]) => y === 1000 && x === us + 990 * 60_000_000)).toBe(true);
    expect(points.at(-1)![0]).toBe(us + 999 * 60_000_000);
    expect(points.map((p) => p[0])).toEqual([...points.map((p) => p[0])].sort((a, b) => a - b));
  });

  it("drops epoch values under a neutral name, and the whole chart when nothing is left", () => {
    expect(
      boundedChartSeries({
        x_unit: "us",
        series: [line("a", [1.7e9, 1.7e9 + 1]), line("b", [1.7e12, 1.7e12 + 1])],
      }),
    ).toBeNull();
  });
});

describe("the walkthrough reads what o2-ai and the server projection send", () => {
  // The golden is o2-ai's projection of these events, and the server's projection must match it.
  const golden = { expected: WALKTHROUGH_PREVIEWS_EXPECTED };
  const detail = parseChatDetail({
    session_id: "s1",
    title: "t",
    created_at: 1,
    updated_at: 1,
    last_committed_seq: golden.expected.last_seq,
    turns: golden.expected.turns.map((turn: Record<string, unknown>) => ({
      ...turn,
      turn_id: "t1",
      status: "completed",
    })),
  });
  const reloaded = projectRecord(detail.turns ?? [], "owner", {
    timezone: "UTC",
    scrubModels: false,
  })[1];

  it("shows a list step's first 10 rows of 42 and an object step's fields and link", () => {
    const [streams, alert, destination] = stepsOf(reloaded, "default");
    expect(destination.result?.fields).toContainEqual([
      "url",
      "https://hooks.slack.com/[redacted]",
    ]);
    expect(JSON.stringify(destination.result)).not.toContain("tok-123");
    expect(streams.tool).toBe("StreamList");
    expect(streams.result?.total).toBe(42);
    expect(streams.result?.items).toHaveLength(10);
    expect(streams.result?.columns?.slice(0, 3)).toEqual(["name", "stream_type", "stats.doc_num"]);
    expect(streams.result?.items?.[0]).toMatchObject({
      name: "default",
      "stats.doc_num": "18200000",
    });
    expect(alert.tool).toBe("GetAlert");
    expect(alert.result?.fields?.[0]).toEqual(["name", "checkout-5xx"]);
    expect(alert.result?.fields?.length).toBeLessThanOrEqual(12);
    expect(alert.link).toMatchObject({ resource_type: "alert", target: { alert_id: "2qXyz" } });
  });
});
