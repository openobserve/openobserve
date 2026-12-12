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

import { describe, expect, it, vi } from "vitest";

import { gt, raw } from "@/types/i18n";

import approvedDelete from "./__fixtures__/record/approved-delete/frames.json";
import modelScrub from "./__fixtures__/record/model-scrub/frames.json";
import stopped from "./__fixtures__/record/stopped/frames.json";
import toolRedaction from "./__fixtures__/record/tool-redaction/frames.json";
import unknownFrame from "./__fixtures__/record/unknown-frame/frames.json";
import { prepareTurns, type StoredTurn } from "./record";
import {
  CHAT_SCHEMA,
  chatJson,
  chatMarkdown,
  fileStem,
  type ExportContext,
  type ExportSource,
} from "./useChatExport";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;

const NOW = Date.UTC(2026, 9, 21, 9, 5);

const ctx: ExportContext = {
  org: "default",
  timezone: "UTC",
  now: NOW,
  product: `${brandNames.autobot}`,
  t: gt,
};

const source = (turns: unknown, over: Partial<ExportSource> = {}): ExportSource => ({
  title: "Checkout 5xx spike",
  created: NOW - 60_000,
  origin: "alert",
  turns: turns as StoredTurn[],
  messages: [],
  ...over,
});

describe("chatMarkdown", () => {
  it("heads the file with the whole first prompt line when the title is that line cut short (#21)", () => {
    const line =
      "Why are checkout errors spiking in the payments service and what changed in the last deploy";
    const cut = "Why are checkout errors spiking in the payments service and what changed in the";
    const messages = [
      { role: "user", content: `${line}\nsecond line` },
      { role: "assistant", content: "Because." },
    ];
    const heading = (over: Partial<ExportSource>) =>
      chatMarkdown(source([], { messages: messages as never, ...over }), ctx).split("\n\n")[0];
    expect(heading({ title: cut })).toBe(`# ${line}`);
    expect(heading({ title: `${cut}…` })).toBe(`# ${line}`);
    expect(heading({ title: cut, titleSource: "renamed" })).toBe(`# ${cut}`);
    expect(heading({ title: "Checkout errors" })).toBe("# Checkout errors");
  });

  it("writes the heading, the export line and each turn as You and the assistant", () => {
    const md = chatMarkdown(source(approvedDelete.turns), ctx);
    const lines = md.split("\n\n");
    expect(lines[0]).toBe("# Checkout 5xx spike");
    expect(lines[1]).toBe("Exported 09:05 UTC · default");
    expect(md).toContain("**You**\n\nDelete the stale alert");
    expect(md).toContain(`**${brandNames.autobot}**`);
    expect(md).toMatch(/Worked through 2 steps \(SearchAlerts, o2_delete\)/);
    expect(md).toMatch(/Approved by you at \d\d:\d\d · Deleted 1 of 1/);
    expect(md.endsWith("\n")).toBe(true);
  });

  it("scrubs model names to the model", () => {
    const md = chatMarkdown(source(modelScrub.turns), ctx);
    expect(md).not.toMatch(/claude|gemini|sonnet/i);
    expect(md).toContain("the model");
  });

  it("says where an answer was stopped", () => {
    expect(chatMarkdown(source(stopped.turns), ctx)).toMatch(
      /Stopped at \d\d:\d\d · findings kept/,
    );
  });

  it("falls back to the saved transcript for a chat stored without turns", () => {
    const md = chatMarkdown(
      source([], {
        messages: [
          { role: "user", content: raw("legacy question") },
          { role: "assistant", content: raw("legacy answer") },
        ],
      }),
      ctx,
    );
    expect(md).toContain("legacy question");
    expect(md).toContain("legacy answer");
  });

  it("drops claim markers from prose but keeps code that looks like one", () => {
    const answerText = [
      "Errors rose at 09:00 [^call_ab12].",
      "Match with `[^a-z]` inline.",
      "```sql",
      "SELECT * FROM logs WHERE msg ~ '[^a-z]' [^x1]",
      "```",
    ].join("\n");
    const md = chatMarkdown(
      source([], {
        messages: [
          { role: "user", content: raw("why?") },
          { role: "assistant", content: raw(answerText) },
        ],
      }),
      ctx,
    );
    expect(md).not.toContain("[^call_");
    expect(md).toContain("Errors rose at 09:00.");
    expect(md).toContain("Match with `[^a-z]` inline.");
    expect(md).toContain("SELECT * FROM logs WHERE msg ~ '[^a-z]' [^x1]");
  });

  it("keeps tool names but never tool inputs or outputs", () => {
    const md = chatMarkdown(source(toolRedaction.turns), ctx);
    const raw = JSON.stringify(toolRedaction.turns);
    expect(raw).toContain("context");
    expect(md).not.toContain('"context"');
  });
});

describe("chatMarkdown withQueries", () => {
  it("is the download plus each step's query in a fence, never its rows", () => {
    const plain = chatMarkdown(source(toolRedaction.turns), ctx);
    const md = chatMarkdown(source(toolRedaction.turns), ctx, { withQueries: true });
    expect(md).toContain("```sql\nSELECT count(*) FROM checkout WHERE level='error'\n```");
    expect(md).toContain("```sql\nSELECT * FROM payments_audit\n```");
    expect(md).not.toContain("1287");
    expect(md).not.toContain("card 4111");
    const withoutFences = md.replace(/\n\n```sql\n[^`]*```/g, "");
    expect(withoutFences).toBe(plain);
  });

  it("redacts secrets in queries and text", () => {
    const turns = structuredClone(toolRedaction.turns) as typeof toolRedaction.turns;
    turns[0]!.frames[1]!.context!.sql = "SELECT * FROM t WHERE auth = 'Bearer abc.def.ghi-123'";
    const md = chatMarkdown(source(turns), ctx, { withQueries: true });
    expect(md).not.toContain("abc.def.ghi-123");
    expect(md).toContain("[redacted]");
  });

  it("puts each turn's queries under that turn's answer when a turn has no user text", () => {
    const step = (callId: string, sql: string, answer: string) => [
      { type: "tool_call", tool: "SearchSQL", context: { sql }, call_id: callId },
      { type: "tool_result", tool: "SearchSQL", success: true, call_id: callId },
      { type: "message_delta", content: answer },
      { type: "complete" },
    ];
    const turns = [
      ...structuredClone(toolRedaction.turns),
      { turn_id: "t-cont", created: 1772418720000000, frames: step("c2", "SELECT 2", "a2") },
      {
        turn_id: "t-3",
        created: 1772418780000000,
        user: { text: "q3" },
        frames: step("c3", "SELECT 3", "a3"),
      },
    ];
    const md = chatMarkdown(source(turns), ctx, { withQueries: true });
    expect(md.split("FROM checkout WHERE level='error'").length).toBe(2);
    expect(md.indexOf("SELECT 2")).toBeLessThan(md.indexOf("a2"));
    expect(md.indexOf("a2")).toBeLessThan(md.indexOf("q3"));
    expect(md.indexOf("q3")).toBeLessThan(md.indexOf("SELECT 3"));
  });
});

describe("chatMarkdown withQueries, exact queries", () => {
  const step = (tool: string, context: Record<string, unknown>) =>
    chatMarkdown(
      source([
        {
          turn_id: "t-1",
          created: NOW * 1000,
          user: { text: "q" },
          frames: [
            { type: "tool_call", tool, context, call_id: "c1" },
            { type: "tool_result", tool, success: true, call_id: "c1" },
            { type: "message_delta", content: "a" },
            { type: "complete" },
          ],
        },
      ]),
      ctx,
      { withQueries: true },
    );

  it("decodes a base64 SQL step before redacting it", () => {
    const encoded = btoa("SELECT * FROM logs WHERE password = 'hunter22'");
    const md = step("SearchSQL", {
      sql: encoded,
      request_body: { query: { sql: encoded }, encoding: "base64" },
    });
    expect(md).not.toContain(encoded);
    expect(md).not.toContain("hunter22");
    expect(md).toContain("```sql\nSELECT * FROM logs WHERE password = [redacted]\n```");
  });

  it("keeps a traces step's filter", () => {
    const md = step("SearchTraces", { filter: "service_name = 'checkout'" });
    expect(md).toContain("```\nservice_name = 'checkout'\n```");
  });

  it("decodes the base64 SQL of an o2_-prefixed step before redacting it", () => {
    const encoded = btoa("SELECT * FROM logs WHERE password = 'hunter22'");
    const md = step("o2_SearchSQL", {
      sql: encoded,
      request_body: { query: { sql: encoded }, encoding: "base64" },
    });
    expect(md).not.toContain(encoded);
    expect(md).not.toContain("hunter22");
    expect(md).toContain("```sql\nSELECT * FROM logs WHERE password = [redacted]\n```");
  });

  it("keeps a query carried only on the step's result frame", () => {
    const md = chatMarkdown(
      source([
        {
          turn_id: "t-1",
          created: NOW * 1000,
          user: { text: "q" },
          frames: [
            { type: "tool_call", tool: "o2_tools_call", context: {}, call_id: "c1" },
            {
              type: "tool_result",
              tool: "o2_tools_call",
              success: true,
              call_id: "c1",
              query: { language: "promql", text: "up", stream_type: "metrics" },
            },
            { type: "message_delta", content: "a" },
            { type: "complete" },
          ],
        },
      ]),
      ctx,
      { withQueries: true },
    );
    expect(md).toContain("```promql\nup\n```");
  });

  it("keeps a PromQL POST step's nested query", () => {
    const md = step("PrometheusRangeQueryPost", { request_body: { query: "up", start: 1 } });
    expect(md).toContain("```promql\nup\n```");
  });

  it("keeps the queries of a chat this browser alone holds", () => {
    const messages = [
      { role: "user", content: raw("q") },
      {
        role: "assistant",
        content: raw("a"),
        contentBlocks: [
          { type: "tool_call", tool: "SearchSQL", context: { sql: "SELECT 1 FROM local" } },
          { type: "text", text: "a" },
        ],
      },
    ];
    const md = chatMarkdown(source([], { messages: messages as never }), ctx, {
      withQueries: true,
    });
    expect(md).toContain("```sql\nSELECT 1 FROM local\n```");
  });
});

describe("chatJson", () => {
  it("writes the stored turns under the chat schema", () => {
    const json = chatJson(source(approvedDelete.turns), ctx);
    expect(json).toMatchObject({
      schema: CHAT_SCHEMA,
      exported_at: NOW,
      org: "default",
      title: "Checkout 5xx spike",
      origin: "alert",
    });
    expect(json.turns).toHaveLength(approvedDelete.turns.length);
  });

  it("writes the export audience's turns: model names and keys scrubbed, unknown frames gone", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const scrubbed = JSON.stringify(chatJson(source(modelScrub.turns), ctx));
    expect(scrubbed).not.toMatch(/gpt-4o|claude-3|gemini-1|"model"|"model_provider"/i);
    expect(scrubbed).toContain("the model");
    const known = chatJson(source(unknownFrame.turns), ctx);
    expect(JSON.stringify(known)).not.toContain("hologram");
    expect(known.turns).toEqual(
      prepareTurns(unknownFrame.turns as StoredTurn[], "export", {
        timezone: "UTC",
        scrubModels: true,
        t: gt,
      }),
    );
    warn.mockRestore();
  });

  it("builds turns from the saved transcript of a chat a legacy tab wrote", () => {
    const json = chatJson(
      source([], {
        messages: [
          { role: "user", content: raw("why 5xx?") },
          { role: "assistant", content: raw("The gateway timed out.") },
        ],
      }),
      ctx,
    );
    expect(json.turns).toHaveLength(1);
    expect(json.turns[0].user?.text).toBe("why 5xx?");
  });
});

describe("fileStem", () => {
  it("slugs the title and stamps the minute in the org zone", () => {
    expect(fileStem("Checkout 5xx spike in prod!", ctx)).toBe(
      "o2-assistant-checkout-5xx-spike-in-prod-20261021-0905",
    );
    expect(fileStem("   ", ctx)).toBe("o2-assistant-chat-20261021-0905");
    expect(fileStem("x", { now: NOW, timezone: "Asia/Kolkata" })).toBe(
      "o2-assistant-x-20261021-1435",
    );
  });
});

describe("a resumed turn's marker in an export", () => {
  const MARKER = "[o2-approval-result apr_8322fe27c073007f4499]";
  const resumed = (): StoredTurn[] =>
    [
      {
        turn_id: "t1",
        user: { text: "Build a checkout dashboard" },
        frames: [{ type: "message_delta", content: "I will create it." }, { type: "complete" }],
      },
      {
        turn_id: "t2",
        user: { text: MARKER },
        frames: [{ type: "message_delta", content: "Added the panels." }, { type: "complete" }],
      },
    ] as StoredTurn[];

  it("leaves the marker out of the Markdown, from turns and from live messages", () => {
    const md = chatMarkdown(source(resumed()), ctx);
    expect(md).not.toContain("o2-approval-result");
    expect(md).toContain("Added the panels.");
    const live = chatMarkdown(
      source([], {
        messages: [
          { role: "user", content: raw("Build a checkout dashboard") },
          { role: "assistant", content: raw("I will create it.") },
          { role: "user", content: raw(MARKER) },
          { role: "assistant", content: raw("Added the panels.") },
        ],
      }),
      ctx,
    );
    expect(live).not.toContain("o2-approval-result");
    expect(live.match(/\*\*You\*\*/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it("drops the marker prompt from the JSON turns and keeps the answer", () => {
    const json = JSON.stringify(chatJson(source(resumed()), ctx));
    expect(json).not.toContain("o2-approval-result");
    expect(json).toContain("Added the panels.");
  });
});
