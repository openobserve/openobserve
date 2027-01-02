// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import {
  NEW_WINDOW_US,
  SEEN_WINDOW_US,
  countClusters,
  cveListSql,
  hasFindings,
  hasImages,
  imageCaseTitle,
  imageListSql,
  planText,
  targetVersion,
  toAffectedImages,
  toClusters,
  toCveClusters,
  toCvePackages,
  toCveRows,
  toImageRows,
  toPackagePlans,
  type VulnSnapshot,
} from "./vulnerabilities";

const t = i18n.global.t as unknown as TranslateFn;
const HOUR = 3_600_000_000;

describe("targetVersion", () => {
  const GO = ["1.24.13", "1.25.7", "1.26.0-rc.3"];
  it.each<[string, string, string[][], string | null]>([
    [
      "the highest first fix on the installed line",
      "10.1.15",
      [
        ["9.0.99", "10.1.35"],
        ["10.1.58", "11.0.25"],
      ],
      "10.1.58",
    ],
    ["numbers compared as numbers", "1.2.3", [["1.2.9"], ["1.2.10", "2.0.0"]], "1.2.10"],
    ["the v prefix kept", "v0.17.0", [["v0.17.1"], ["v0.17.2"]], "v0.17.2"],
    ["the only version any CVE lists, on any line", "6.0.13", [["7.0.9"], ["7.0.9"]], "7.0.9"],
    [
      "another line when the installed one covers too little",
      "10.1.15",
      [["10.1.35"], ["11.0.3"]],
      "11.0.3",
    ],
    [
      "a fix on its own line, not one between two lines",
      "1.20.7",
      [GO, ["1.25.9", "1.26.2"]],
      "1.25.9",
    ],
    [
      "a line newer than every fix, past a pre-release",
      "v1.20.7",
      [GO, ["1.21.4"], ["1.26.12"]],
      "1.26.12",
    ],
    [
      "no older line as an upgrade",
      "2.1.0",
      [
        ["1.9.4", "2.1.3"],
        ["1.9.5", "2.2.1"],
      ],
      "2.2.1",
    ],
    [
      "none when only a pre-release's own number is listed",
      "1.26.1",
      [["1.27.0-rc.3"], ["1.27.0"]],
      null,
    ],
    ["the target of the CVEs that have a fix", "1.2.3", [["1.2.4", "2.0.0"], []], "1.2.4"],
    [
      "past every fix on the line, not only the first",
      "1.2.4",
      [["1.2.3", "1.2.7"], ["1.2.5"]],
      "1.2.7",
    ],
    ["none when the only fix is older", "2.1.0", [["1.9.4"]], null],
    ["none when the only fix is installed", "v2.1.0", [["2.1.0"]], null],
    [
      "the only fix of a distribution version",
      "3.0.2-0ubuntu1.12",
      [["3.0.2-0ubuntu1.13"]],
      "3.0.2-0ubuntu1.13",
    ],
    ["none for a pre-release", "1.24.0", [["1.24.1"], ["1.24.2-rc.1"]], null],
    [
      "none for distribution versions",
      "3.0.2-0ubuntu1.12",
      [["3.0.2-0ubuntu1.13"], ["3.0.2-0ubuntu1.15"]],
      null,
    ],
  ])("gives %s", (_, installed, fixes, expected) => {
    expect(targetVersion(installed, fixes)).toBe(expected);
  });
});

describe("planText", () => {
  const plan = (n: number, input = {}, hit = {}) =>
    planText(t, {
      image: "shop/api:1.4",
      workloads: 2,
      clusters: ["dev-1"],
      scannedAt: Date.UTC(2026, 11, 30, 6, 5) * 1000,
      last: Date.UTC(2026, 11, 30, 7, 0) * 1000,
      url: "https://o2.example.com/v",
      packages: toPackagePlans(
        Array.from({ length: n }, (_, i) => ({
          cve: `CVE-2026-${10_000 + i}`,
          package: `package-with-a-long-name-${i}`,
          installed: "1.0.0",
          fixed: "1.0.1, 2.0.0",
          sev: 4,
          high: 1,
          score: 9.8,
          link: `https://advisories.example.com/cve-2026-${10_000 + i}`,
          ...hit,
        })),
      ),
      ...input,
    });

  it("names the image, the upgrade, its critical CVE and the page", () => {
    expect(plan(1)).toBe(
      [
        "Rebuild shop/api:1.4",
        "2 workloads · dev-1 · last scanned Dec 30, 06:05 UTC",
        "",
        "Start with 1 package:",
        "- package-with-a-long-name-0 1.0.0 -> 1.0.1 (covers its 1 CVE; 1 critical)",
        "",
        "Critical CVEs, with the versions the scanner lists:",
        "- CVE-2026-10000 package-with-a-long-name-0: 1.0.1, 2.0.0 https://advisories.example.com/cve-2026-10000",
        "",
        "All packages and CVEs: https://o2.example.com/v",
        "After rebuilding, look for the new tag on that page.",
      ].join("\n"),
    );
  });

  it("names the last report without a scan time, a move to another line and CVEs left open", () => {
    const hits = [
      { cve: "CVE-1", package: "stdlib", installed: "v1.20.7", fixed: "1.25.7, 1.26.0-rc.3" },
      { cve: "CVE-2", package: "stdlib", installed: "v1.20.7", fixed: "" },
      { cve: "CVE-3", package: "tar", installed: "1", fixed: "" },
    ].map((h) => ({ ...h, sev: 0, score: 9.1, high: h.cve === "CVE-1" ? 1 : 0 }));
    const text = plan(0, { scannedAt: null, packages: toPackagePlans(hits) });
    expect(text).toContain("last reported Dec 30, 07:00 UTC");
    expect(text).toContain("Start with 1 package:");
    expect(text).toContain(
      "- stdlib v1.20.7 -> 1.25.7 (moves from 1.20 to 1.25; covers 1 of 2 CVEs; 1 CVE has no fixed version; 1 not rated with score 7.0+)",
    );
  });

  it.each([30, 200])("fits a note and says what it leaves out of %i packages", (n) => {
    const text = plan(n);
    expect(text.length).toBeLessThanOrEqual(4000);
    const packages = text.match(/ -> /g)!.length;
    const cves = text.match(/^- CVE-/gm)?.length ?? 0;
    expect(cves).toBeLessThan(n);
    expect(text).toContain(`${n - cves} more critical CVEs are listed on the page`);
    if (packages < n) expect(text).toContain(`Then ${n - packages} more packages`);
    expect(packages === n || cves === 0).toBe(true);
  });
});

it("keeps the tag in the case title of an image too long for one", () => {
  const long = (tag: string) => imageCaseTitle(`registry.acme.io/${"team/".repeat(60)}web:${tag}`);
  expect(long("1.2").length).toBeLessThanOrEqual(255);
  expect([long("1.2"), long("1.3")]).toEqual([
    expect.stringMatching(/^Rebuild .*web:1\.2$/),
    expect.stringMatching(/^Rebuild .*web:1\.3$/),
  ]);
});

describe("queries over the attached streams", () => {
  const scans = {
    name: "scans",
    columns: new Set(["class_uid", "o2_vuln_cve", "o2_vuln_image", "cluster"]),
  };
  const eu = {
    name: 'eu "2"',
    columns: new Set([...scans.columns, "o2_vuln_score", "o2_vuln_scan_image"]),
  };
  const reportsOnly = { name: "reports", columns: new Set(["class_uid", "o2_vuln_scan_image"]) };

  it("reads every stream with findings, naming only columns it has", () => {
    const sql = cveListSql([scans, eu, reportsOnly]);
    const [first, second, ...more] = sql.split(" UNION ALL ");
    expect(more).toEqual([]);
    expect(first).toContain("CAST(NULL AS DOUBLE) AS score");
    expect(first).toContain('FROM "scans" WHERE class_uid = 2002');
    expect(second).toContain("TRY_CAST(o2_vuln_score AS DOUBLE) AS score");
    expect(second).toContain('FROM "eu ""2""" WHERE');
    expect(sql).not.toMatch(/o2_vuln_title|reports/);
  });

  it("lists images from report rows as well, each with the stream it came from", () => {
    const sql = imageListSql([scans, eu, reportsOnly], ["it's:1"]);
    expect(sql.match(/class_uid IN \(2002, 6007\)/g)).toHaveLength(3);
    expect(sql).toContain("NULLIF(o2_vuln_scan_image, '') AS image, 'reports' AS source");
    expect(sql).toContain("image IN ('it''s:1')");
    expect(imageListSql([scans], [])).toContain("image IN ('')");
  });

  it("knows when there is nothing to list yet", () => {
    expect([scans, reportsOnly].map((s) => [hasFindings(s), hasImages(s)])).toEqual([
      [true, true],
      [false, true],
    ]);
    expect(hasImages({ name: "logs", columns: new Set(["message"]) })).toBe(false);
  });
});

describe("rows", () => {
  const newest = 1_000 * HOUR;
  const snap: VulnSnapshot = {
    streams: [],
    start: 0,
    end: newest,
    newest,
    oldest: newest - 14 * 24 * HOUR,
    cutoff: newest - SEEN_WINDOW_US,
  };

  // One image can rate it medium while another has it unrated with a high score.
  it("marks a CVE new only when its first high run is recent and is not in the oldest scans", () => {
    const isNew = (since: number | null, oldest = snap.oldest, high = 1) =>
      toCveRows(
        [{ cve: "CVE-1", last: newest, sev: 2, high }],
        new Map(since === null ? [] : [["CVE-1", since]]),
        { ...snap, oldest },
        newest,
      )[0].isNew;
    expect(isNew(newest - 24 * HOUR)).toBe(true);
    expect(isNew(newest - NEW_WINDOW_US - HOUR)).toBe(false);
    expect(isNew(newest - 24 * HOUR, newest - 53 * HOUR)).toBe(false);
    expect(isNew(null)).toBe(false);
    expect(isNew(newest - 24 * HOUR, snap.oldest, 0)).toBe(false);
  });

  it("drops a title that only repeats the CVE id", () => {
    const packages = toCvePackages([{ cve: "CVE-1", packages: "tar\t1\t" }]);
    const title = (value: string) =>
      toCveRows([{ cve: "CVE-1", title: value }], new Map(), snap, newest, new Map(), packages)[0]
        .title;
    expect([title("CVE-1"), title("tar: CVE-1"), title("tar: reads past the end")]).toEqual([
      "",
      "",
      "tar: reads past the end",
    ]);
  });

  it("keeps a link only when it is a web address", () => {
    const link = (value: string) =>
      toCveRows([{ cve: "CVE-1", link: value }], new Map(), snap, newest)[0].link;
    expect(link("https://advisories.example.com/1")).toBe("https://advisories.example.com/1");
    expect(link("javascript:alert(1)")).toBe("");
  });

  it("names the clusters an image still runs in, all of them once it is gone, and those that stopped", () => {
    const { list, byImage } = toClusters(
      [
        { image: "a:1", clusters: "dev", last: newest },
        { image: "a:1", clusters: "prod", last: snap.cutoff - HOUR },
        { image: "b:1", clusters: "prod", last: snap.cutoff - HOUR },
      ],
      snap.cutoff,
    );
    expect(list.map((c) => [c.id, c.stopped])).toEqual([
      ["dev", false],
      ["prod", true],
    ]);
    const images = [
      { image: "a:1", last: newest },
      { image: "b:1", last: snap.cutoff - HOUR },
    ];
    const prod = { name: "prod", goneSince: snap.cutoff - HOUR };
    expect(toImageRows(images, [], byImage, snap.cutoff).map((r) => r.clusters)).toEqual([
      [{ name: "dev" }],
      [prod],
    ]);
    expect(byImage.get("a:1")).toEqual([{ name: "dev" }, prod]);
  });

  it("counts a CVE's images per cluster, most images first, the same in its row and its drawer", () => {
    const old = snap.cutoff - HOUR;
    const hits = [
      {
        cve: "CVE-1",
        clusters: `a=b=2=${newest}, dev=2=${newest}, prod=10=${newest}, staging=12=${old}`,
      },
      { cve: "CVE-2", clusters: "" },
    ];
    const rows = toCveRows(hits, new Map(), snap, newest, toCveClusters(hits, snap.cutoff));
    expect(rows.map((r) => r.clusters)).toEqual([
      [
        { name: "prod", images: 10 },
        { name: "a=b", images: 2 },
        { name: "dev", images: 2 },
        { name: "staging", images: 12, goneSince: old },
      ],
      [],
    ]);

    const tar = { image: "a:1", package: "tar", installed: "1" };
    const [both, dev, gone] = toAffectedImages(
      [
        { ...tar, last: newest - HOUR, clusters: "prod", fixed: "2" },
        { ...tar, last: newest, clusters: "dev", fixed: "2, 3" },
        { image: "b:1", last: newest, clusters: "dev" },
        { image: "b:1", last: old, clusters: "dev, prod, staging" },
        { image: "c:1", last: old - HOUR, clusters: "staging" },
      ],
      snap.cutoff,
    );
    const left = (name: string, goneSince = old) => ({ name, goneSince });
    expect([both, dev, gone].map((a) => a.clusters)).toEqual([
      [{ name: "dev" }, { name: "prod" }],
      [{ name: "dev" }, left("prod"), left("staging")],
      [left("staging", old - HOUR)],
    ]);
    expect(both.upgrades).toEqual([{ packages: ["tar"], installed: "1", fixed: ["2", "3"] }]);
    expect(countClusters([both, dev, gone])).toEqual([
      { name: "dev", images: 2 },
      { name: "prod", images: 1 },
      { ...left("staging"), images: 2 },
    ]);
  });

  it("leads with the package in the most images, then the shortest name, each with its versions", () => {
    const hit = {
      cve: "CVE-1",
      packages: "libc-bin\t5\t2.36, 2.35\nglibc-common\t9\t\nglibc\t9\t2.34\nlibc6\t28\t2.36",
    };
    const [row] = toCveRows([hit], new Map(), snap, newest, new Map(), toCvePackages([hit]));
    expect(row.packages.map((p) => [p.name, p.fixed.join()])).toEqual([
      ["libc6", "2.36"],
      ["glibc", "2.34"],
      ["glibc-common", ""],
      ["libc-bin", "2.35,2.36"],
    ]);
    expect(row.fixed).toEqual(["2.34", "2.35", "2.36"]);
  });

  it.each([
    ["the highest of each stream, added", "prod=2, prod=3, dev=4", 7],
    ["none when no row names one", "prod=0", 0],
  ])("counts workloads: %s", (_, workloads, total) => {
    const [row] = toImageRows([{ image: "app:1", workloads }], [], new Map(), 0);
    expect(row.workloads).toBe(total);
  });

  it("calls an image clean only when its report says so", () => {
    const row = (scan_findings: unknown, cves = 0) => {
      const [r] = toImageRows(
        [{ image: "a:1", last: newest, scan_findings }],
        cves ? [{ image: "a:1", cves }] : [],
        new Map(),
        snap.cutoff,
      );
      return [r.clean, r.counted, r.missing];
    };
    expect(row(0)).toEqual([true, true, false]);
    expect(row(3)).toEqual([false, false, true]);
    expect(row(null)).toEqual([false, false, false]);
    expect(row(0, 2)).toEqual([false, true, false]);
  });
});
