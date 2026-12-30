// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";

import { b64DecodeUnicodeSafe } from "@/utils/formatters";
import type { StreamPlan } from "./streamPlan";
import {
  defaultBookmarkFields,
  eventIdOf,
  huntEventsQuery,
  minutesOfPeriod,
  periodOfMinutes,
  pickFields,
  sqlStream,
  storedPlans,
  templateDraft,
} from "./hunts";

describe("hunt windows", () => {
  it("names a relative window in whole days or hours when it divides evenly", () => {
    expect(periodOfMinutes(1440)).toBe("1d");
    expect(periodOfMinutes(10080)).toBe("7d");
    expect(periodOfMinutes(240)).toBe("4h");
    expect(periodOfMinutes(90)).toBe("90m");
    expect(minutesOfPeriod("24h")).toBe(1440);
    expect(minutesOfPeriod("15m")).toBe(15);
  });
});

describe("huntEventsQuery", () => {
  it("opens a cross-source query on every source with the hunt kept active", () => {
    const q = huntEventsQuery(
      "h1",
      { relativeMinutes: 1440 },
      { kind: "cross", query: { kind: "ip", value: "185.220.101.47" }, plans: [] },
    );
    expect(q).toMatchObject({
      stream: "__all__",
      hunt_kind: "ip",
      hunt: "185.220.101.47",
      period: "1d",
      hunt_id: "h1",
    });
  });

  it("opens a SQL query on its stream in SQL mode, with a fixed window pinned", () => {
    const sql = `SELECT * FROM "sysmon_process" WHERE image LIKE '%certutil%'`;
    const q = huntEventsQuery("h2", { start: 10, end: 20 }, { kind: "sql", sql });
    expect(q).toMatchObject({ stream: "sysmon_process", sql_mode: "true", from: "10", to: "20" });
    expect(b64DecodeUnicodeSafe(q.query, "")).toBe(sql);
  });

  it("finds the first stream a SQL query reads, quoted or bare", () => {
    expect(sqlStream(`select x from "vpc_flow" where a = 1`)).toBe("vpc_flow");
    expect(sqlStream("SELECT * FROM okta_auth")).toBe("okta_auth");
    expect(sqlStream("SELECT 1")).toBe("");
  });
});

describe("bookmark fields", () => {
  it("ticks only populated fields, preferred columns first, up to fifty", () => {
    const fields: Record<string, unknown> = { zeta: "1", empty: "", dash: "-", none: null };
    for (let i = 0; i < 60; i++) fields[`f${String(i).padStart(2, "0")}`] = i;
    fields.actor_user_name = "dave";
    fields._timestamp = 5;
    const picked = defaultBookmarkFields(fields);
    expect(picked).toHaveLength(50);
    expect(picked.slice(0, 2)).toEqual(["_timestamp", "actor_user_name"]);
    expect(picked).not.toContain("empty");
    expect(picked).not.toContain("dash");
    expect(picked).not.toContain("none");
  });

  it("keeps only the picked fields and finds the row's id", () => {
    const row = { _o2_id: "abc", id: 7, user: "dave", host: "win-fin-07" };
    expect(pickFields(row, ["host", "missing"])).toEqual({ host: "win-fin-07" });
    expect(eventIdOf(row)).toBe("abc");
    expect(eventIdOf({ id: 7 })).toBe("7");
    expect(eventIdOf({ user: "dave" })).toBeNull();
  });
});

describe("stored hunts", () => {
  it("stores plans without their stats", () => {
    const plan = {
      stream: "vpc_flow",
      sourceLabel: "VPC",
      columns: { ip: "srcaddr" },
      outcomeColumn: null,
      failure: null,
      volume: { docNum: 1, timeMinUs: 1, timeMaxUs: 2 },
      dstIpColumns: ["dstaddr"],
    } as StreamPlan;
    expect(storedPlans([plan])).toEqual([
      {
        stream: "vpc_flow",
        columns: { ip: "srcaddr" },
        failure: null,
        actionColumn: null,
        messageColumn: null,
        dstIpColumns: ["dstaddr"],
        urlColumns: [],
      },
    ]);
  });

  it("turns a template into an active, unscheduled hunt that names its template", () => {
    const draft = templateDraft({
      id: "lolbins",
      name: "LOLBins",
      hypothesis: "Living off the land",
      techniques: ["T1218"],
      timeRange: { relativeMinutes: 1440 },
      queries: [{ kind: "sql", sql: "SELECT 1", stream: "sysmon_process" }],
    });
    expect(draft).toMatchObject({
      status: "active",
      outcome: null,
      schedule: null,
      templateId: "lolbins",
      techniques: ["T1218"],
    });
  });
});
