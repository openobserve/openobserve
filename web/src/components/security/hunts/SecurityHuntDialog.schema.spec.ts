// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";
import type { HuntDraft } from "@/services/securityHunts";
import { draftOf, huntFormValues } from "./SecurityHuntDialog.schema";

const base: HuntDraft = {
  name: "LOLBins",
  hypothesis: "",
  techniques: [],
  status: "active",
  outcome: null,
  timeRange: { relativeMinutes: 1440 },
  queries: [{ kind: "sql", sql: `SELECT * FROM "sysmon_process"`, stream: "sysmon_process" }],
  schedule: null,
  templateId: null,
};

describe("draftOf", () => {
  it("takes the stream from edited SQL instead of keeping the old one", () => {
    const values = { ...huntFormValues(base), sqls: [`SELECT * FROM "okta_auth"`] };
    expect(draftOf(values, base).queries[0]).toEqual({
      kind: "sql",
      sql: `SELECT * FROM "okta_auth"`,
      stream: "okta_auth",
    });
  });

  it("takes the stream from the FROM clause, not from a string literal or comment", () => {
    const sql = `-- from notes\nSELECT 'from cache' AS label, * FROM "sysmon_process"`;
    const values = { ...huntFormValues(base), sqls: [sql] };
    expect(draftOf(values, base).queries[0]).toEqual({
      kind: "sql",
      sql,
      stream: "sysmon_process",
    });
  });

  it("keeps the stored stream while the SQL is unchanged", () => {
    expect(draftOf(huntFormValues(base), base).queries[0]).toEqual(base.queries[0]);
  });
});
