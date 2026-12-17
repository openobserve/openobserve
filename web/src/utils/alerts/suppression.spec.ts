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
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import type { SuppressionFormValue, SuppressionFunction } from "@/ts/interfaces/alert";
import {
  isBareAggregate,
  issueFieldPath,
  parseSuppressedBy,
  passOneOf,
  rowsText,
  sqlStream,
  suppressionFromWire,
  suppressionIssues,
  suppressionReason,
  suppressionSummary,
  suppressionToWire,
  placeSuppressionError,
  partErrorText,
  SUMMARY_MARK,
  summarySegments,
  summaryReason,
} from "./suppression";

const t = i18n.global.t as unknown as TranslateFn;

const FUNCTIONS: SuppressionFunction[] = [
  {
    name: "alert_firing",
    label: "Alert is firing",
    args: [{ name: "alert_id", label: "Alert", type: "alert_id", required: true }],
  },
  {
    name: "any_alert_firing_in_folder",
    label: "Any alert in a folder is firing",
    args: [{ name: "folder_id", label: "Folder", type: "folder_id", required: true }],
  },
  { name: "maintenance", label: "Maintenance window", args: [] },
];
const NAMES: Record<string, string> = { a1: "upstream_down", a2: "edge_5xx", f1: "platform" };
const ctx = {
  functions: FUNCTIONS,
  nameOf: (item: { args: Record<string, unknown> }) =>
    NAMES[String(Object.values(item.args)[0] ?? "")],
};

const firing = (id: string, negate = false) => ({
  fn: "alert_firing",
  args: { alert_id: id },
  negate,
});
const form = (over: Partial<SuppressionFormValue> = {}): SuppressionFormValue => ({
  match: "any",
  items: [],
  query: null,
  combine: "or",
  ...over,
});
const SQL = `SELECT 1 FROM "deployments" WHERE status = 'in_progress'`;

describe("suppressionToWire / suppressionFromWire", () => {
  it("an empty rule is null both ways", () => {
    expect(suppressionToWire(null)).toBeNull();
    expect(suppressionToWire(form())).toBeNull();
    expect(suppressionToWire(form({ query: { sql: "   " } }))).toBeNull();
    expect(suppressionFromWire(null)).toBeNull();
    expect(suppressionFromWire({ conditions: { match: "any", items: [] } })).toBeNull();
  });

  it("omits query and combine when only conditions are set", () => {
    expect(suppressionToWire(form({ items: [firing("a1")] }))).toEqual({
      conditions: {
        match: "any",
        items: [{ fn: "alert_firing", args: { alert_id: "a1" }, negate: false }],
      },
    });
  });

  it("omits combine for a query on its own", () => {
    expect(suppressionToWire(form({ query: { sql: SQL }, combine: "and" }))).toEqual({
      conditions: { match: "any", items: [] },
      query: { sql: SQL },
    });
  });

  it("keeps the contract's worked example byte for byte", () => {
    const wire = {
      conditions: { match: "any", items: [firing("2rXk9fQaZ1")] },
      query: { sql: SQL },
      combine: "or",
    };
    const back = suppressionToWire(suppressionFromWire(wire));
    expect(JSON.stringify(back)).toBe(JSON.stringify(wire));
  });

  it("reads the editor's own shape and defaults what is missing", () => {
    expect(suppressionFromWire(form({ items: [firing("a1", true)], match: "all" }))).toEqual(
      form({ items: [firing("a1", true)], match: "all" }),
    );
    expect(suppressionFromWire({ conditions: { items: [{ fn: "x" }] } })).toEqual(
      form({ items: [{ fn: "x", args: {}, negate: false }] }),
    );
  });

  it("keeps an open, blank query box so it can be flagged", () => {
    expect(suppressionFromWire({ query: { sql: "" } })).toEqual(form({ query: { sql: "" } }));
  });
});

describe("suppressionSummary", () => {
  const say = (f: SuppressionFormValue | null) => suppressionSummary(f, ctx, t);

  it("is null for an empty rule", () => {
    expect(say(null)).toBeNull();
    expect(say(form())).toBeNull();
  });

  it("one condition", () => {
    expect(say(form({ items: [firing("a1")] }))).toBe("Suppresses when upstream_down is firing.");
  });

  it("a negated condition", () => {
    expect(say(form({ items: [firing("a1", true)] }))).toBe(
      "Suppresses when upstream_down is not firing.",
    );
  });

  it("any joins with or, all with and", () => {
    const items = [
      firing("a1"),
      { fn: "any_alert_firing_in_folder", args: { folder_id: "f1" }, negate: false },
    ];
    expect(say(form({ items }))).toBe(
      "Suppresses when upstream_down is firing or any alert in platform is firing.",
    );
    expect(say(form({ items, match: "all" }))).toBe(
      "Suppresses when upstream_down is firing and any alert in platform is firing.",
    );
  });

  it("a query on its own", () => {
    expect(say(form({ query: { sql: SQL } }))).toBe(
      "Suppresses when the query on deployments returns rows.",
    );
  });

  it("conditions and a query, either or both", () => {
    const base = { items: [firing("a1")], query: { sql: SQL } };
    expect(say(form(base))).toBe(
      "Suppresses when upstream_down is firing, or when the query on deployments returns rows.",
    );
    expect(say(form({ ...base, combine: "and" }))).toBe(
      "Suppresses when upstream_down is firing and the query on deployments returns rows.",
    );
  });

  it("a function with no wording reads from its catalog label", () => {
    expect(say(form({ items: [{ fn: "maintenance", args: {}, negate: false }] }))).toBe(
      "Suppresses when Maintenance window.",
    );
  });
});

describe("suppressionIssues", () => {
  it("flags blank arguments, a blank query and too many conditions", () => {
    const items = Array.from({ length: 11 }, () => firing("a1"));
    items[2] = firing("");
    const issues = suppressionIssues(form({ items, query: { sql: " " } }), t);
    expect(issues.map((i) => issueFieldPath(i.path))).toEqual([
      "suppression.items",
      "suppression.items[2].args.alert_id",
      "suppression.query.sql",
    ]);
  });

  it("refuses a query over 8 KiB", () => {
    const sql = `SELECT 1 FROM "a" WHERE x = '${"y".repeat(8200)}'`;
    expect(suppressionIssues(form({ query: { sql } }), t)[0].path).toEqual([
      "suppression",
      "query",
      "sql",
    ]);
  });

  it("a complete rule has none", () => {
    expect(suppressionIssues(form({ items: [firing("a1")], query: { sql: SQL } }), t)).toEqual([]);
  });
});

describe("SQL helpers", () => {
  it.each([
    [SQL, "deployments"],
    ["select count(*) from logs_x", "logs_x"],
    ["SELECT 1", null],
  ])("sqlStream(%s) = %s", (sql, stream) => expect(sqlStream(sql)).toBe(stream));

  it.each([
    ["SELECT count(*) FROM deployments", true],
    ["SELECT count(*) FROM d GROUP BY service", false],
    ["SELECT count(*) AS n FROM d HAVING n > 0", false],
    [SQL, false],
    ["SELECT 'count(x)' FROM d", false],
  ])("isBareAggregate(%s) = %s", (sql, bare) => expect(isBareAggregate(sql)).toBe(bare));
});

describe("suppressed_by", () => {
  const record = {
    summary: "upstream_down firing",
    conditions: [{ fn: "alert_firing", label: "upstream_down", negate: false, result: true }],
    query: { ran: false, rows: null },
    combine: "or",
    verdict: true,
  };

  it("parses the JSON string a run records, and drops what it cannot read", () => {
    expect(parseSuppressedBy(JSON.stringify(record))).toMatchObject(record);
    expect(parseSuppressedBy("{not json")).toBeNull();
    expect(parseSuppressedBy("")).toBeNull();
    expect(parseSuppressedBy(null)).toBeNull();
    expect(parseSuppressedBy('{"verdict":true}')).toEqual({ verdict: true, conditions: [] });
  });

  it("the reason names the true parts, else the recorded summary", () => {
    expect(suppressionReason(parseSuppressedBy(record)!, t)).toBe("upstream_down is firing");
    expect(
      suppressionReason(
        {
          conditions: [{ ...record.conditions[0] }],
          query: { ran: true, rows: "1" },
          verdict: true,
        } as any,
        t,
      ),
    ).toBe("upstream_down is firing; Query returned 1 row");
    expect(
      suppressionReason(
        { summary: "Suppressed: Alert is firing: DB down", conditions: [], verdict: true } as any,
        t,
      ),
    ).toBe("Alert is firing: DB down");
    expect(
      suppressionReason(
        { conditions: [], query: { ran: true, rows: "2+" }, verdict: true } as any,
        t,
      ),
    ).toBe("Query returned 2+ rows");
  });

  it("row counts read 0, 1 or 2+", () => {
    expect([rowsText("0", t), rowsText("1", t), rowsText("2+", t), rowsText(null, t)]).toEqual([
      "0 rows",
      "1 row",
      "2+ rows",
      "—",
    ]);
  });

  it("pass one folds any / all over what was evaluated", () => {
    const c = (result: boolean | null) => ({ fn: "f", result });
    expect(passOneOf({ conditions: [c(false), c(true)], verdict: true })).toBe(true);
    expect(passOneOf({ conditions: [c(false), c(true)], match: "all", verdict: false })).toBe(
      false,
    );
    expect(passOneOf({ conditions: [c(null)], verdict: false })).toBeNull();
  });
});

describe("server errors", () => {
  const form = {
    match: "any" as const,
    items: [
      { fn: "alert_firing", args: { alert_id: "2rXk9fQaZ1" }, negate: false },
      { fn: "alert_firing", args: { alert_id: "rt1" }, negate: false },
      { fn: "any_alert_firing_in_folder", args: { folder_id: "gone" }, negate: false },
      { fn: "label_equals", args: { label: "x" }, negate: false },
    ],
    query: { sql: "SELECT 1 FROM x WHERE" },
    combine: "or" as const,
  };
  const reject = (message: string, status = 400) => ({
    response: { status, data: { code: status, message } },
  });
  const place = (message: string, status = 400) =>
    placeSuppressionError(reject(message, status), form, "rt1", t);

  it("ignores errors that are not about the rule", () => {
    expect(place("Alert already exists")).toBeNull();
    expect(placeSuppressionError({ message: "Network Error" }, form, null, t)).toBeNull();
  });

  it("puts a reference error on the condition that names it", () => {
    expect(
      place("Invalid suppression rule: ReferenceNotFound: alert 2rXk9fQaZ1 does not exist"),
    ).toEqual({
      "suppression.items[0].args.alert_id":
        "This alert no longer exists. Pick another alert or remove this condition.",
    });
    expect(
      place("Invalid suppression rule: ReferenceNotFound: folder gone does not exist"),
    ).toEqual({
      "suppression.items[2].args.folder_id":
        "This folder no longer exists. Pick another folder or remove this condition.",
    });
    expect(
      place(
        "Invalid suppression rule: RealtimeReference: alert rt1 is a real-time alert and keeps no firing state",
      ),
    ).toHaveProperty(["suppression.items[1].args.alert_id"]);
    expect(
      place(
        "Invalid suppression rule: SelfReference: an alert cannot be suppressed by its own state",
      ),
    ).toEqual({
      "suppression.items[1].args.alert_id":
        "An alert can't be suppressed by its own state. Pick another alert.",
    });
  });

  it("puts function errors on the row with that function", () => {
    expect(
      Object.keys(
        place(
          "Invalid suppression rule: UnknownFunction: unknown suppression function 'label_equals'",
        )!,
      ),
    ).toEqual(["suppression.items[3].fn"]);
    expect(
      Object.keys(
        place(
          "Invalid suppression rule: InvalidArgs: invalid arguments for 'label_equals': missing field `label`",
        )!,
      ),
    ).toEqual(["suppression.items[3].fn"]);
  });

  it("puts query errors on the query box", () => {
    expect(
      place("Invalid suppression rule: InvalidQuery: sql parser error: Expected an expression"),
    ).toEqual({
      "suppression.query.sql": "Query does not parse: sql parser error: Expected an expression",
    });
    expect(
      place(
        'Invalid suppression rule: InvalidQuery: Stream "deploys" not found in schema, skipping alert evaluation',
      ),
    ).toEqual({ "suppression.query.sql": "Stream deploys not found in this organization." });
    expect(place("Invalid suppression rule: InvalidQuery: the query is empty")).toEqual({
      "suppression.query.sql": expect.stringContaining("Write a query"),
    });
    expect(place("Invalid suppression rule: InvalidQuery: only a SELECT query is allowed")).toEqual(
      {
        "suppression.query.sql": "Write one SELECT query.",
      },
    );
  });

  it("an access error marks each reference it names", () => {
    expect(
      Object.keys(
        place(
          "The suppression rule references what you cannot read: alert 2rXk9fQaZ1, folder gone",
          403,
        )!,
      ),
    ).toEqual(["suppression.items[0].args.alert_id", "suppression.items[2].args.folder_id"]);
  });

  it("a composite reference goes on its row; an unknown key on the rule header", () => {
    expect(
      place(
        "Invalid suppression rule: CompositeReference: alert 2rXk9fQaZ1 is a composite alert; reference one of its member alerts instead",
      ),
    ).toEqual({
      "suppression.items[0].args.alert_id":
        "This is a composite alert. Pick one of its member alerts instead.",
    });
    expect(
      place("Invalid suppression rule: InvalidRule: unknown field `x` on a condition"),
    ).toEqual({
      suppression:
        "This rule has a setting this version can't read (unknown field `x` on a condition). Remove the rule and add it again.",
    });
  });

  it("a window longer than the stream allows reads as such", () => {
    expect(
      place(
        'Invalid suppression rule: InvalidQuery: Query period is greater than max query range of 24 hours for stream "deployments"',
      ),
    ).toEqual({
      "suppression.query.sql":
        "This alert's window is longer than deployments allows (24 hours). Shorten the alert's period or query another stream.",
    });
  });

  it("anything it cannot place goes on the row itself", () => {
    expect(place("Invalid suppression rule: Internal: db down")).toEqual({
      suppression: "Internal: db down",
    });
    expect(
      place(
        "Invalid suppression rule: RealtimeAlert: suppression rules are only available on scheduled alerts",
      ),
    ).toEqual({
      suppression: "Real-time alerts can't be suppressed. Switch to Scheduled or remove the rule.",
    });
  });

  it("a Test part's error reads like the save's", () => {
    expect(
      partErrorText(
        { code: "ReferenceNotFound", message: "ReferenceNotFound: alert a does not exist" },
        t,
      ),
    ).toBe("This alert no longer exists. Pick another alert or remove this condition.");
    expect(partErrorText({ code: "Query", message: "Query: search failed" }, t)).toBe(
      "search failed",
    );
  });
});

describe("summary marks", () => {
  it("brackets names so the editor can bold them, and splits them back out", () => {
    const text = suppressionSummary(
      {
        match: "any",
        items: [{ fn: "alert_firing", args: { alert_id: "a1" }, negate: false }],
        query: { sql: 'SELECT 1 FROM "deployments"' },
        combine: "or",
      },
      { functions: [], nameOf: () => "upstream_down", mark: SUMMARY_MARK },
      t,
    );
    expect(summarySegments(text!)).toEqual([
      { text: "Suppresses when ", name: false },
      { text: "upstream_down", name: true },
      { text: " is firing, or when the query on ", name: false },
      { text: "deployments", name: true },
      { text: " returns rows.", name: false },
    ]);
  });

  it("an unfinished condition makes the summary say so", () => {
    expect(
      suppressionSummary(
        {
          match: "any",
          items: [{ fn: "alert_firing", args: { alert_id: "" }, negate: false }],
          query: null,
          combine: "or",
        },
        { functions: [], nameOf: () => undefined },
        t,
      ),
    ).toBe("Finish the conditions to see what this rule does.");
  });

  it("the list's reason drops the summary's lead", () => {
    expect(summaryReason("Suppressed: Alert is firing: DB down")).toBe("Alert is firing: DB down");
  });
});
