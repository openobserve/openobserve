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

import { stepsOf, trailGroups } from "@/composables/assistant/evidence";
import type { ChatMessage, ContentBlock } from "@/ts/interfaces/chat";
import { gt, raw, type TranslateFn } from "@/types/i18n";

import { queryFragments, sourceTitle, stepLine, stepVerb, workSummary } from "./evidenceText";

// The trail line as the producer leaves it, from the tool_result shapes the server sends.
const lineOf = (block: Partial<ContentBlock>) =>
  stepLine(
    stepsOf(
      { role: "assistant", content: raw(""), contentBlocks: [{ type: "tool_call", ...block }] },
      "acme",
    )[0],
    gt,
  );

describe("stepLine / stepVerb", () => {
  it("shows an update_memory result as its own one line", () => {
    const memory = (resultMessage: string) =>
      lineOf({ tool: "update_memory", stepState: "done", resultMessage });
    expect(memory("Saved to org memory · rev 4\nUse it.")).toBe("Saved to org memory · rev 4");
    expect(memory("Sent for approval: org memory changes need approval.")).toBe(
      "Sent for approval",
    );
    expect(memory("Not saved: too long; trim it")).toBe("Not saved: too long");
  });

  it("reads a CLI step's exit code and stdout and stderr line counts from its summary", () => {
    const summary = { return_code: 1, stdout_lines: 4, stderr_lines: 2 } as any;
    expect(
      lineOf({
        tool: "cli_kubectl",
        callArgs: { command: "kubectl get pods" },
        stepState: "done",
        summary,
      }),
    ).toBe("Ran kubectl get pods · exit 1 · 4 lines · stderr 2 lines");
  });

  it("leaves out an empty stderr and counts stdout lines from the response", () => {
    expect(
      lineOf({
        tool: "cli_ls",
        callArgs: { command: "ls" },
        stepState: "done",
        result: { exitCode: 0, stdout: "a\nb\n" },
        summary: { stderr_lines: 0 } as any,
      }),
    ).toBe("Ran ls · exit 0 · 2 lines");
  });

  it("counts a VRL test's input events", () => {
    const summary = { input_count: 3 } as any;
    expect(lineOf({ tool: "testFunction", stepState: "done", summary })).toBe(
      "Ran test function · 3 input events",
    );
  });

  it("names a CLI step by its command, falling back to the tool", () => {
    const [step] = stepsOf(
      {
        role: "assistant",
        content: raw(""),
        contentBlocks: [{ type: "tool_call", tool: "cli_exec", stepState: "done" }],
      },
      "acme",
    );
    expect(stepVerb(step, gt)).toBe("Ran cli_exec");
    expect(stepVerb({ ...step, command: "df -h" }, gt)).toBe("Ran df -h");
  });

  it("shows a failed step's error after its head", () => {
    expect(
      lineOf({ tool: "o2_GetAlert", stepState: "failed", resultMessage: "alert not found" }),
    ).toBe("Get alert failed · alert not found");
  });

  it("titles a failed query by the server's own sentence, not its raw error body", () => {
    const body = {
      code: 10002,
      message: "Service unavailable",
      error_detail: "x".repeat(400),
      trace_id: "4bf92f3577b34da6",
    };
    const failed = { tool: "SearchSQL", stepState: "failed" as const };
    expect(lineOf({ ...failed, resultMessage: `Error 503: ${JSON.stringify(body)}` })).toBe(
      "Query failed · Service unavailable",
    );
    expect(lineOf({ ...failed, resultMessage: "Error 404: Not Found" })).toBe(
      "Query failed · Not Found",
    );
    expect(
      lineOf({
        ...failed,
        resultMessage:
          'Error during planning: ErrorCode# {"code":20010,"message":"Search query timed out"}',
      }),
    ).toBe("Query failed · Search query timed out");
  });

  it("says an interrupted step stopped before it finished", () => {
    expect(lineOf({ tool: "o2_StreamList", call_id: "c" })).toBe(
      "Listed streams · stopped before it finished",
    );
  });
});

describe("a queued delete's row", () => {
  const ask: ContentBlock = {
    type: "tool_call",
    tool: "o2_delete",
    call_id: "d1",
    callArgs: { resource_type: "stream", name: "app_logs" },
  } as ContentBlock;
  const card = {
    type: "approval",
    approval: { id: "card-1", kind: "delete", targets: [{ type: "stream", name: "app_logs" }] },
  } as unknown as ContentBlock;
  const decided = (resolved: Record<string, unknown>) =>
    ({ type: "approval_result", resolved: { id: "card-1", ...resolved } }) as ContentBlock;
  const rowOf = (blocks: ContentBlock[]) =>
    stepsOf({ role: "assistant", content: raw(""), contentBlocks: blocks }, "acme")[0];

  const answer = (blocks: ContentBlock[]) =>
    ({ role: "assistant", content: raw(""), contentBlocks: blocks }) as ChatMessage;
  const done = { ...ask, stepState: "done" } as ContentBlock;

  it("is a request, never a deletion, while its card waits", () => {
    const live = answer([done]);
    for (const step of [
      rowOf([ask, card]),
      stepsOf(live, "acme", { messages: [live], live: true })[0],
    ]) {
      expect(step.kind).toBe("delete_request");
      expect(step.state).toBe("waiting");
      expect(stepLine(step, gt)).toBe("Asked to delete app_logs");
    }
  });

  it("deleted nothing when its turn ended without a card or before the step finished", () => {
    const ended = answer([done]);
    for (const step of [
      rowOf([done]),
      stepsOf(ended, "acme", { messages: [ended], live: false })[0],
      rowOf([{ ...ask, call_id: "d1" } as ContentBlock]),
    ]) {
      expect([step.state, stepLine(step, gt)]).toEqual(["interrupted", "app_logs not deleted"]);
    }
  });

  it("reads a decision a later turn made on its card", () => {
    const first = answer([ask, card]);
    const withdrawn = answer([decided({ approved: false, withdrawn: true })]);
    const step = stepsOf(first, "acme", { messages: [first, withdrawn], live: false })[0];
    expect([step.state, stepLine(step, gt)]).toEqual(["interrupted", "app_logs not deleted"]);
    const approved = answer([decided({ approved: true })]);
    expect(stepsOf(first, "acme", { messages: [first, approved], live: true })[0].state).toBe(
      "done",
    );
  });

  it("follows the decision on its card", () => {
    const approved = rowOf([
      ask,
      card,
      decided({ approved: true, items: [{ type: "stream", name: "app_logs", status: "done" }] }),
    ]);
    expect([approved.state, stepLine(approved, gt)]).toEqual(["done", "Deleted app_logs"]);
    for (const resolved of [{ approved: false }, { approved: false, expired: true }]) {
      const denied = rowOf([ask, card, decided(resolved)]);
      expect([denied.state, stepLine(denied, gt)]).toEqual(["interrupted", "app_logs not deleted"]);
    }
    const failed = rowOf([
      ask,
      card,
      decided({ approved: true, outcome: "failed", detail: "403" }),
    ]);
    expect(failed.state).toBe("failed");
  });

  it("keeps a named delete, which runs only after approval, as a deletion", () => {
    const step = rowOf([
      { type: "tool_call", tool: "DeleteDashboard", stepState: "done", callArgs: { name: "x" } },
    ]);
    expect(stepLine(step, gt)).toBe("Deleted x");
  });
});

describe("queryFragments", () => {
  it("shows what tells each query from its siblings, verbatim", () => {
    expect(
      queryFragments([
        "SELECT status, count(*) FROM app_logs WHERE service='cart' AND status>=500 GROUP BY status",
        "SELECT msg, count(*) FROM app_logs WHERE service='cart' AND msg LIKE '%redis%'",
        "SELECT region, count(*) FROM app_logs WHERE service='cart' AND status>=500 GROUP BY region",
        "SELECT count(*) FROM app_logs WHERE service='redis'",
        "SELECT p99(latency) FROM app_logs WHERE service='cart'",
      ]),
    ).toEqual([
      "status>=500 GROUP BY status",
      "msg LIKE '%redis%'",
      "status>=500 GROUP BY region",
      "service='redis'",
      "p99(latency)",
    ]);
  });

  it("keeps a lone query's whole filter, and an AND inside quotes or brackets", () => {
    expect(queryFragments(["SELECT * FROM t WHERE a=1 AND b=2"])).toEqual(["a=1 AND b=2"]);
    expect(queryFragments(["SELECT * FROM t WHERE (a AND b) AND msg='x AND y'"])).toEqual([
      "(a AND b) AND msg='x AND y'",
    ]);
  });

  it("drops the row cap, which tells no two queries apart", () => {
    expect(
      queryFragments([
        "SELECT count(*) FROM a WHERE level='error' ORDER BY x LIMIT 100",
        "SELECT count(*) FROM b LIMIT 100 OFFSET 20",
      ]),
    ).toEqual(["level='error' ORDER BY x", "count(*)"]);
  });

  it("leaves text it cannot read as SQL alone", () => {
    expect(queryFragments(["rate(http_requests_total[5m])"])).toEqual([
      "rate(http_requests_total[5m])",
    ]);
  });
});

describe("workSummary", () => {
  const step = (tool: string, callId: string, over: Partial<ContentBlock> = {}): ContentBlock => ({
    type: "tool_call",
    tool,
    call_id: callId,
    stepState: "done",
    ...over,
  });
  const schema = (callId: string, stream: string) =>
    step("StreamSchema", callId, { context: { stream_name: stream } });
  const query = (callId: string, over: Partial<ContentBlock> = {}) =>
    step("SearchSQL", callId, { callArgs: { stream_name: "default", sql: "SELECT 1" }, ...over });
  const summary = (blocks: ContentBlock[], durationMs: number | null = null, t = gt) =>
    workSummary(
      trailGroups(stepsOf({ role: "assistant", content: raw(""), contentBlocks: blocks }, "acme")),
      durationMs,
      t,
    );

  it.each([
    [
      "names each kind of work in order, then the steps and the time",
      [step("StreamList", "l"), schema("s", "checkout"), query("a"), query("b")],
      4_200,
      "Listed streams, read the checkout schema, and ran 2 queries · 4 steps · 4 s",
    ],
    [
      "says the queries once when every row is one",
      [query("a"), query("b")],
      null,
      "Ran 2 queries",
    ],
    [
      "counts the schemas folded into one row",
      [schema("s1", "default"), schema("s2", "other"), query("a")],
      null,
      "Read 2 schemas and ran 1 query · 2 steps",
    ],
    [
      "names commands, changes and other tools",
      [
        step("kubectl", "c", { context: { command: "get pods" } }),
        step("o2_UpdateAlert", "u"),
        step("ListAlerts", "t"),
      ],
      null,
      "Ran 1 command, made 1 change, and used 1 tool · 3 steps",
    ],
    [
      "says a failed step last",
      [query("f", { stepState: "failed" }), query("a")],
      null,
      "Ran 1 query and 1 step failed · 2 steps",
    ],
    [
      "counts a step that stopped short without naming work it did not do",
      [query("a", { stepState: "interrupted" })],
      2_000,
      "1 step · 2 s",
    ],
  ])("%s", (_name, blocks, durationMs, expected) => {
    expect(summary(blocks as ContentBlock[], durationMs as number | null)).toBe(expected);
  });

  it("keeps the case of a stream name that opens the sentence", () => {
    const leading = ((key: string, ...rest: unknown[]) =>
      key === "assistant.steps.work.schema"
        ? `${(rest[0] as { stream: string }).stream} için şema okundu`
        : (gt as (...args: unknown[]) => string)(key, ...rest)) as unknown as TranslateFn;
    expect(summary([schema("s", "checkout")], null, leading)).toBe(
      "checkout için şema okundu · 1 step",
    );
  });
});

describe("sourceTitle", () => {
  const titleOf = (block: Partial<ContentBlock>) =>
    sourceTitle(
      stepsOf(
        {
          role: "assistant",
          content: raw(""),
          contentBlocks: [{ type: "tool_call", stepState: "done", ...block }],
        },
        "acme",
      )[0],
      gt,
    );
  const window = {
    start_time: Date.UTC(2026, 9, 14, 8, 13) * 1000,
    end_time: Date.UTC(2026, 9, 14, 9, 13) * 1000,
  };

  it("says what the step did, its stream only where the verb does not name it, and its window", () => {
    expect(
      titleOf({
        tool: "SearchSQL",
        callArgs: { stream_name: "checkout", sql: "SELECT 1", ...window },
      }),
    ).toMatch(/^Queried checkout · \d\d:\d\d–\d\d:\d\d /);
    expect(
      titleOf({
        tool: "SearchTraces",
        callArgs: { stream_name: "spans", query: "SELECT 1", ...window },
      }),
    ).toMatch(/^Searched traces · spans · /);
    expect(titleOf({ tool: "StreamList" })).toBe("Listed streams");
  });
});
