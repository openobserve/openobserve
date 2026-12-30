// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";

import {
  checksByRule,
  detectionState,
  groupByLogsource,
  installedBySigmaId,
  installedStreamsBySigmaId,
  isPartlyInstalled,
  notInstalledOn,
  rulesForSource,
  streamsBySource,
  matchedRunnable,
  ruleCounts,
  ruleStreams,
  streamsForRule,
  toMicros,
  contentBadge,
  contentStateOf,
  foldDiff,
  forkDetectionName,
  hasNewerVersion,
  installedVersionOf,
  needsReview,
  yamlLineDiff,
} from "./content";
import type { CatalogRule } from "@/services/securitySigma";
import { detectionAlertName } from "@/utils/security/detection";
import { SOURCE_TYPE_BY_ID } from "@/views/Security/__fixtures__/securitySourceTypes";

const meta = (over: Record<string, unknown>) =>
  ({
    isSiem: true,
    sigmaId: "",
    sigmaYaml: "",
    level: "medium",
    severityId: 3,
    techniques: [],
    tactics: [],
    logsource: "",
    sourceType: "",
    ...over,
  }) as any;

describe("installedBySigmaId", () => {
  it("indexes SIEM detections by the Sigma rule they run", () => {
    const map = installedBySigmaId([
      { alert: { name: "a" }, meta: meta({ sigmaId: "r1" }) },
      { alert: { name: "b" }, meta: meta({ sigmaId: "r1" }) },
      { alert: { name: "c" }, meta: meta({ sigmaId: "" }) },
      { alert: { name: "d" }, meta: meta({ sigmaId: "r2", isSiem: false }) },
    ]);
    expect(map.get("r1")?.map((r) => r.alert.name)).toEqual(["a", "b"]);
    expect(map.has("r2")).toBe(false);
  });
});

describe("installed streams per rule", () => {
  it("keeps a two-stream rule ready until a detection runs it on both streams", () => {
    const installed = installedStreamsBySigmaId([
      { alert: { stream_name: "ct_us" }, meta: meta({ sigmaId: "r1" }) },
      { alert: { stream_name: "ct_us" }, meta: meta({ sigmaId: "r2", isSiem: false }) },
    ]);
    expect([...(installed.get("r1") ?? [])]).toEqual(["ct_us"]);
    expect(installed.has("r2")).toBe(false);
    const pending = notInstalledOn(["ct_us", "ct_eu"], installed.get("r1"));
    expect(pending).toEqual(["ct_eu"]);
    expect(notInstalledOn(["ct_us"], undefined)).toEqual(["ct_us"]);
    const row = { streams: ["ct_us", "ct_eu"], runnable: ["ct_us", "ct_eu"], installed: true };
    expect(ruleCounts([{ ...row, pending }])).toEqual({ ready: 1, installed: 1, applies: 1 });
    expect(ruleCounts([{ ...row, pending: [] }]).ready).toBe(0);
    expect(isPartlyInstalled({ ...row, pending })).toBe(true);
    expect(isPartlyInstalled({ ...row, pending: [] })).toBe(false);
    expect(isPartlyInstalled({ ...row, installed: false, pending })).toBe(false);
  });
});

const catalogRule = (key: string, sources: string[], logsourceLabel: string): CatalogRule => ({
  key,
  id: key,
  title: key,
  description: null,
  status: null,
  author: null,
  date: null,
  modified: null,
  level: "high",
  tags: [],
  techniques: [],
  tactics: [],
  falsepositives: [],
  references: [],
  logsource: {},
  logsourceLabel,
  correlation: false,
  timespanMinutes: null,
  yaml: "",
  sources,
});

const ctRule = catalogRule(
  "ct1",
  ["aws_cloudtrail", "ocsf_native"],
  "product=aws service=cloudtrail",
);
const oktaRule = catalogRule("okta1", ["okta_system_log"], "product=okta service=okta");
const ct2 = catalogRule("ct2", ["aws_cloudtrail"], "product=aws service=cloudtrail");

describe("source matching", () => {
  const cloudtrail = SOURCE_TYPE_BY_ID.get("aws_cloudtrail")!;

  it("links a rule to the source types it was written for, and back", () => {
    expect(rulesForSource(cloudtrail, [ctRule, oktaRule, ct2])).toEqual([ctRule, ct2]);
  });

  it("finds the org's streams a rule can run on", () => {
    const bySource = streamsBySource([
      { name: "ct", fields: ["eventname", "eventsource"], sourceId: "aws_cloudtrail" },
      { name: "empty", fields: [], sourceId: null },
    ]);
    expect(bySource.get("aws_cloudtrail")).toEqual(["ct"]);
    expect(streamsForRule(ctRule, bySource)).toEqual(["ct"]);
  });
});

describe("checksByRule", () => {
  it("records per stream how each rule the server compiled runs there", () => {
    const cloudtrail = SOURCE_TYPE_BY_ID.get("aws_cloudtrail")!;
    const compiled = (runnable: boolean) => ({
      where: runnable ? "x" : "",
      runnable,
      unsupported: [],
      assumedAbsent: [],
      fields: [],
    });
    const checks = checksByRule([
      {
        stream: "ct",
        source: cloudtrail,
        applicable: [
          { key: "ct1", compiled: compiled(true) },
          { key: "ct2", compiled: compiled(false) },
        ],
      },
      {
        stream: "ct_b",
        source: cloudtrail,
        applicable: [{ key: "ct1", compiled: compiled(true) }],
      },
    ]);
    expect(checks.get("ct1")?.map((c) => c.stream)).toEqual(["ct", "ct_b"]);
    expect(checks.get("ct2")?.[0].compiled.runnable).toBe(false);
  });
});

describe("groupByLogsource", () => {
  it("counts rules per logsource, busiest first", () => {
    const groups = groupByLogsource([ctRule, oktaRule, ct2]);
    expect(groups).toEqual([
      { key: "product=aws service=cloudtrail", label: "product=aws service=cloudtrail", count: 2 },
      { key: "product=okta service=okta", label: "product=okta service=okta", count: 1 },
    ]);
  });
});

describe("detection state", () => {
  it("converts ms to µs and treats 0 as unknown", () => {
    expect(toMicros(1_700_000_000_000)).toBe(1_700_000_000_000_000);
    expect(toMicros(0)).toBeNull();
  });

  it("uses the last run outcome for erroring, and disabled wins", () => {
    expect(detectionState({ enabled: true, last_outcome: "error" })).toBe("erroring");
    expect(detectionState({ enabled: true, last_outcome: "firing" })).toBe("enabled");
    expect(detectionState({ enabled: false, last_outcome: "error" })).toBe("disabled");
  });

  it("flags a rule whose notifications fail as notify failing, not healthy", () => {
    expect(detectionState({ enabled: true, last_outcome: "notify_failed" })).toBe("notifyFailing");
    expect(detectionState({ enabled: false, last_outcome: "notify_failed" })).toBe("disabled");
  });
});

describe("Content counters", () => {
  it("counts a rule the server compiled for a stream as applying, so ready never exceeds applies", () => {
    const bySource = new Map([["aws_cloudtrail", ["ct"]]]);
    const compiled = { where: "x", runnable: true, unsupported: [], assumedAbsent: [], fields: [] };
    const check = { stream: "edr", source: SOURCE_TYPE_BY_ID.get("aws_cloudtrail")!, compiled };
    expect(ruleStreams(oktaRule, bySource, [check])).toEqual(["edr"]);
    expect(ruleStreams(ctRule, bySource, [{ ...check, stream: "ct" }])).toEqual(["ct"]);

    const rows = [
      { streams: ruleStreams(oktaRule, bySource, [check]), runnable: ["edr"], installed: false },
      { streams: ["ct"], runnable: ["ct"], installed: true },
      { streams: ["ct"], runnable: [], installed: false },
      { streams: [], runnable: [], installed: false },
    ];
    const counts = ruleCounts(rows);
    expect(counts).toEqual({ ready: 1, installed: 1, applies: 3 });
    expect(counts.ready).toBeLessThanOrEqual(counts.applies);
  });

  it("does not count a rule as ready when it only compiles on another source's streams", () => {
    const compiled = { where: "x", runnable: true, unsupported: [], assumedAbsent: [], fields: [] };
    const okta = SOURCE_TYPE_BY_ID.get("okta_system_log")!;
    const ct = SOURCE_TYPE_BY_ID.get("aws_cloudtrail")!;
    const generic = { ...ctRule, sources: ["ocsf_native"] } as CatalogRule;
    const checks = [
      { stream: "okta", source: okta, compiled },
      { stream: "ct", source: ct, compiled },
    ];
    expect(matchedRunnable(generic, checks)).toEqual([]);
    expect(matchedRunnable(ctRule, checks)).toEqual(["ct"]);
    const counts = ruleCounts([
      { streams: ["okta", "ct"], runnable: ["okta", "ct"], matched: [], installed: false },
      { streams: ["ct"], runnable: ["ct"], matched: ["ct"], installed: false },
    ]);
    expect(counts.ready).toBe(1);
  });
});

const installedAs = (state: string | undefined, version?: string) => ({
  alert: {
    id: `a-${state}-${version}`,
    stream_name: "ct",
    context_attributes: {
      siem: "true",
      sigma_id: "r1",
      ...(state ? { sigma_content: state } : {}),
      ...(version ? { sigma_version: version } : {}),
    },
  },
  meta: meta({ sigmaId: "r1" }),
});

describe("content state", () => {
  it("reads the server's state and treats anything else as unknown", () => {
    expect(contentStateOf(installedAs("update_available"))).toBe("update_available");
    expect(contentStateOf(installedAs("bogus"))).toBeNull();
    expect(contentStateOf(installedAs(undefined))).toBeNull();
  });

  it("takes an unrecorded install as v1", () => {
    expect(installedVersionOf(installedAs("current"))).toBe(1);
    expect(installedVersionOf(installedAs("current", "3"))).toBe(3);
    expect(installedVersionOf(installedAs("current", "x"))).toBe(1);
  });

  it("offers an edited detection the newer version only when one exists", () => {
    expect(hasNewerVersion(installedAs("edited", "1"), 2)).toBe(true);
    expect(hasNewerVersion(installedAs("edited", "2"), 2)).toBe(false);
    expect(hasNewerVersion(installedAs("update_available", "1"), 2)).toBe(true);
    expect(hasNewerVersion(installedAs("current", "2"), 2)).toBe(false);
  });
});

describe("contentBadge", () => {
  it("shows the state most in need of a look", () => {
    expect(contentBadge([], 1)).toBeNull();
    expect(contentBadge([installedAs("current", "1")], 1)).toBeNull();
    expect(contentBadge([installedAs("custom")], null)).toBeNull();
    expect(contentBadge([installedAs("edited", "1")], 1)).toBe("edited");
    expect(contentBadge([installedAs("edited", "1"), installedAs("current", "2")], 2)).toBe(
      "update",
    );
    expect(
      contentBadge([installedAs("update_available", "1"), installedAs("edited", "1")], 2),
    ).toBe("update");
    expect(
      contentBadge([installedAs("update_available", "1"), installedAs("deprecated", "1")], 2),
    ).toBe("deprecated");
  });

  it("asks for a review only of detections with somewhere to go", () => {
    const rows = [
      installedAs("current", "2"),
      installedAs("update_available", "1"),
      installedAs("edited", "2"),
      installedAs("deprecated", "1"),
    ];
    expect(needsReview(rows, 2).map((r) => r.alert.context_attributes.sigma_content)).toEqual([
      "update_available",
      "deprecated",
    ]);
  });

  it("names a fork after its version, so it never takes the edited detection's name", () => {
    expect(forkDetectionName("AWS Root Login", 2, "cloudtrail")).toBe(
      "AWS_Root_Login_v2__cloudtrail",
    );
    expect(forkDetectionName("AWS Root Login", 2, "cloudtrail")).not.toBe(
      forkDetectionName("AWS Root Login", 1, "cloudtrail"),
    );
  });

  it("keeps a long title's fork version, so the name differs from the installed detection's", () => {
    const title = "AWS CloudTrail Logging Disabled By A Principal Outside The Organization";
    const stream = "aws_cloudtrail_production_us_east_1";
    const fork = forkDetectionName(title, 2, stream);
    expect(fork).not.toBe(detectionAlertName(title, stream));
    expect(fork).toContain(`_v2__${stream}_`);
    expect(fork.length).toBeLessThanOrEqual(100);
  });

  it("keeps two rules' forks apart and within 100 characters on a very long stream", () => {
    const stream91 = `aws_cloudtrail_${"x".repeat(76)}`;
    const stream96 = `aws_cloudtrail_${"x".repeat(81)}`;
    const a = forkDetectionName("AWS Root Login", 2, stream91);
    const b = forkDetectionName("AWS IAM Access Key Created", 2, stream91);
    expect(a).not.toBe(b);
    expect(a).not.toBe(detectionAlertName("AWS Root Login", stream91));
    expect(a).toContain("_v2__aws_cloudtrail_");
    for (const fork of [a, b, forkDetectionName("AWS Root Login", 2, stream96)]) {
      expect(fork.length).toBeLessThanOrEqual(100);
    }
    expect(forkDetectionName("AWS Root Login", 2, stream91)).toBe(a);
  });
});

describe("yamlLineDiff", () => {
  it("marks added and removed lines and keeps the rest", () => {
    const before = "title: A\nlevel: high\ndetection:\n  sel: x\n";
    const after = "title: A\nlevel: critical\ndetection:\n  sel: x\n  other: y";
    expect(yamlLineDiff(before, after)).toEqual([
      { kind: "same", text: "title: A" },
      { kind: "removed", text: "level: high" },
      { kind: "added", text: "level: critical" },
      { kind: "same", text: "detection:" },
      { kind: "same", text: "  sel: x" },
      { kind: "added", text: "  other: y" },
    ]);
  });

  it("finds no change between identical texts", () => {
    const text = "a\nb\nc";
    expect(yamlLineDiff(text, `${text}\n`).every((l) => l.kind === "same")).toBe(true);
  });

  it("folds long unchanged runs but keeps context around each change", () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const after = before.replace("line 10", "line ten");
    const rows = foldDiff(yamlLineDiff(before, after), 2);
    expect(rows[0]).toEqual({ kind: "folded", count: 8 });
    expect(rows.slice(1, 3)).toEqual([
      { kind: "same", text: "line 8" },
      { kind: "same", text: "line 9" },
    ]);
    expect(rows.filter((r) => r.kind === "removed")).toEqual([
      { kind: "removed", text: "line 10" },
    ]);
    expect(rows.filter((r) => r.kind === "added")).toEqual([{ kind: "added", text: "line ten" }]);
    expect(rows[rows.length - 1]).toEqual({ kind: "folded", count: 7 });
  });

  it("keeps a short unchanged run whole", () => {
    const rows = foldDiff(yamlLineDiff("a\nb\nc", "a\nx\nc"), 3);
    expect(rows.some((r) => r.kind === "folded")).toBe(false);
  });
});
