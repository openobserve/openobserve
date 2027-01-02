// Copyright 2026 OpenObserve Inc.

// Reads every attached scanner stream: one row per finding per report, plus one row per report.

import { formatInTimeZone } from "date-fns-tz";
import type { I18nText, TranslateFn } from "@/types/i18n";
import { quoteIdent, quoteString } from "@/utils/security/sql";
import type { SeverityTone } from "@/utils/security/severity";
import {
  MAX_NOTE_CHARS,
  MAX_TITLE_CHARS,
} from "@/components/security/SecurityOpenCaseDialog.schema";

/** The pack whose streams hold scanner results. */
export const VULN_PACK = "trivy";
/** The name setup gives the built-in detection; an alert name allows no spaces. */
export const VULN_DETECTION = "New_high_or_critical_CVEs";
const HOUR_US = 3_600_000_000;
/** Without a report for this long, a finding or image reads "Not seen since". */
export const SEEN_WINDOW_US = 48 * HOUR_US;
export const HISTORY_US = 14 * 24 * HOUR_US;
export const NEW_WINDOW_US = 7 * 24 * HOUR_US;
/** One daily scan cycle and some slack: what is this close to the oldest report was there before it. */
const BASELINE_US = 30 * HOUR_US;
export const LIST_LIMIT = 10_000;

/** 0 is not rated, 4 is critical. */
export type SeverityRank = 0 | 1 | 2 | 3 | 4;
export const RANK_TONE: SeverityTone[] = ["unknown", "low", "medium", "high", "critical"];
export const rankLabel = (t: TranslateFn, rank: number) =>
  rank ? t(`siem.severity.${RANK_TONE[rank]}`) : t("siem.vulnerabilities.notRated");

/** An attached scanner stream and the columns it has: SQL that names an unknown one fails as a whole. */
export interface ScannerStream {
  name: string;
  columns: ReadonlySet<string>;
}
/** `current` was reported in the last 48 hours before the newest report; `gone` was not. */
export type Scope = "current" | "gone";

const hasAll = (s: ScannerStream, ...names: string[]) => names.every((c) => s.columns.has(c));
export const hasFindings = (s: ScannerStream) =>
  hasAll(s, "class_uid", "o2_vuln_cve", "o2_vuln_image");
export const hasImages = (s: ScannerStream) =>
  hasFindings(s) || hasAll(s, "class_uid", "o2_vuln_scan_image");

/** The first of `names` with a value, as text. */
function filled(s: ScannerStream, ...names: string[]): string {
  const parts = names.filter((c) => s.columns.has(c)).map((c) => `NULLIF(${c}, '')`);
  if (!parts.length) return "CAST(NULL AS VARCHAR)";
  return parts.length > 1 ? `COALESCE(${parts.join(", ")})` : parts[0];
}
/** A number, as some senders write theirs as text. */
const numeric = (s: ScannerStream, name: string, type: "BIGINT" | "DOUBLE") =>
  s.columns.has(name) ? `TRY_CAST(${name} AS ${type})` : `CAST(NULL AS ${type})`;
const clusterOf = (s: ScannerStream) => filled(s, "o2_vuln_cluster", "cluster");

/** What the lists read of a row; the union needs the same ones, in one order, of every stream. */
const CELLS = {
  cve: (s: ScannerStream) => filled(s, "o2_vuln_cve"),
  // A report row names its image in a column of its own.
  image: (s: ScannerStream) => filled(s, "o2_vuln_image", "o2_vuln_scan_image"),
  package: (s: ScannerStream) => filled(s, "o2_vuln_package"),
  installed: (s: ScannerStream) => filled(s, "o2_vuln_installed"),
  fixed: (s: ScannerStream) => filled(s, "o2_vuln_fixed"),
  title: (s: ScannerStream) => filled(s, "o2_vuln_title"),
  link: (s: ScannerStream) => filled(s, "o2_vuln_link"),
  cluster: clusterOf,
  rank: (s: ScannerStream) =>
    `CASE ${filled(s, "o2_vuln_severity")} WHEN 'CRITICAL' THEN 4 WHEN 'HIGH' THEN 3 WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 1 ELSE 0 END`,
  score: (s: ScannerStream) => numeric(s, "o2_vuln_score", "DOUBLE"),
  source: (s: ScannerStream) => quoteString(s.name),
  workload: (s: ScannerStream) =>
    s.columns.has("report_name")
      ? `concat(${clusterOf(s)}, '/', ${filled(s, "o2_vuln_namespace", "namespace")}, '/', report_name)`
      : "CAST(NULL AS VARCHAR)",
  // Only a report says when the image was scanned and how much was found.
  scan_findings: (s: ScannerStream) =>
    `CASE WHEN class_uid = 6007 THEN ${numeric(s, "finding_count", "BIGINT")} END`,
  scan_time: (s: ScannerStream) =>
    `CASE WHEN class_uid = 6007 THEN ${numeric(s, "time", "BIGINT")} * 1000 END`,
  class_uid: () => "class_uid",
  ts: () => "_timestamp",
};
type Cell = keyof typeof CELLS;

/** The findings of every stream that has any, one branch per stream. */
function findings(streams: ScannerStream[], cells: Cell[], where = ""): string {
  const branches = streams.filter(hasFindings).map((s) => branch(s, cells, `= 2002${where}`));
  return `FROM (${branches.join(" UNION ALL ")}) AS findings`;
}
/** Findings and report rows alike, so an image with nothing found is listed too. */
function reports(streams: ScannerStream[], cells: Cell[]): string {
  const branches = streams.filter(hasImages).map((s) => branch(s, cells, "IN (2002, 6007)"));
  return `FROM (${branches.join(" UNION ALL ")}) AS reports`;
}
const branch = (s: ScannerStream, cells: Cell[], classes: string) =>
  `SELECT ${cells.map((c) => `${CELLS[c](s)} AS ${c}`).join(", ")} FROM ${quoteIdent(s.name)} WHERE class_uid ${classes}`;

/** A row that counts as high: rated high or critical, or unrated with a score of 7.0 or more, as the alert does. */
const HIGH_ROW = "(rank >= 3 OR (rank = 0 AND score >= 7.0))";
const RATING = `MAX(rank) AS sev, MAX(CASE WHEN ${HIGH_ROW} THEN 1 ELSE 0 END) AS high`;
/** Rows of the named CVEs or images only. No value is empty, so an empty list finds nothing. */
const onlyOf = (key: "cve" | "image", names?: string[]) =>
  names ? ` AND ${key} IN (${names.length ? names.map(quoteString).join(", ") : "''"})` : "";
/** The newest list the scanner gave: the highest by text would keep 1.2.9 over 1.2.10. */
const LATEST_FIXED = "last_value(fixed ORDER BY ts) AS fixed";
const list = (value: string) => `array_to_string(array_agg(DISTINCT ${value}), ', ')`;

export const summarySql = (streams: ScannerStream[]) =>
  `SELECT MAX(ts) AS newest, MIN(ts) AS oldest ${reports(streams, ["ts"])} LIMIT 1`;

/** The CVEs or images last reported before `cutoff`. Named in the lists of what is gone, they keep the rest out of memory. */
export const goneSql = (streams: ScannerStream[], key: "cve" | "image", cutoff: number) =>
  `SELECT ${key} ${(key === "cve" ? findings : reports)(streams, [key, "ts"])} WHERE ${key} IS NOT NULL GROUP BY ${key} HAVING MAX(ts) < ${cutoff} ORDER BY MAX(ts) DESC LIMIT ${LIST_LIMIT}`;

// Each distinct pair is grouped first and then counted: exact, and far less memory than a sketch per group.
export const cveListSql = (streams: ScannerStream[], only?: string[]) =>
  `SELECT cve, MAX(last) AS last, COUNT(image) AS images, MAX(sev) AS sev, MAX(high) AS high, MAX(score) AS score, MAX(title) AS title, MAX(link) AS link FROM (SELECT cve, image, MAX(ts) AS last, ${RATING}, MAX(score) AS score, MAX(title) AS title, MAX(link) AS link ${findings(streams, ["cve", "image", "ts", "rank", "score", "title", "link"])} WHERE cve IS NOT NULL${onlyOf("cve", only)} GROUP BY cve, image) AS per_image GROUP BY cve ORDER BY high DESC, sev DESC, score DESC NULLS LAST, cve LIMIT ${LIST_LIMIT}`;

/** One row per CVE that joins what `perGroup` holds of it, cut in the list's order. */
const perCveSql = (joined: string, perGroup: string) =>
  `SELECT cve, ${joined} FROM (${perGroup}) AS per_group GROUP BY cve ORDER BY MAX(high) DESC, MAX(sev) DESC, MAX(score) DESC NULLS LAST, cve LIMIT ${LIST_LIMIT}`;
const WORST = "MAX(last) AS last, MAX(sev) AS sev, MAX(high) AS high, MAX(score) AS score";

/** `cluster=affected images=last seen`. A cluster can be gone while others still report the CVE. */
export const cveClusterSql = (streams: ScannerStream[], cutoff: number, scope: Scope) =>
  perCveSql(
    `${list("concat(cluster, '=', CAST(images AS VARCHAR), '=', CAST(last AS VARCHAR))")} AS clusters`,
    `SELECT cve, cluster, COUNT(image) AS images, ${WORST} FROM (SELECT cve, cluster, image, MAX(ts) AS last, ${RATING}, MAX(score) AS score ${findings(streams, ["cve", "cluster", "image", "ts", "rank", "score"])} WHERE cve IS NOT NULL AND cluster IS NOT NULL GROUP BY cve, cluster, image) AS per_image GROUP BY cve, cluster${scope === "gone" ? ` HAVING MAX(last) < ${cutoff}` : ""}`,
  );

/** One line per package of each CVE: its name, its images and its fixed versions, parted by tabs. */
export const cvePackageSql = (streams: ScannerStream[], only?: string[]) =>
  perCveSql(
    "array_to_string(array_agg(concat(package, chr(9), CAST(images AS VARCHAR), chr(9), fixed)), chr(10)) AS packages",
    `SELECT cve, package, COUNT(image) AS images, ${list("fixed")} AS fixed, ${WORST} FROM (SELECT cve, package, image, fixed, MAX(ts) AS last, ${RATING}, MAX(score) AS score ${findings(streams, ["cve", "package", "image", "fixed", "ts", "rank", "score"])} WHERE cve IS NOT NULL AND package IS NOT NULL${onlyOf("cve", only)} GROUP BY cve, package, image, fixed) AS per_image GROUP BY cve, package`,
  );

/** The first report that rated each CVE high or critical, or unrated with a score of 7.0 or more. */
export const firstHighSql = (streams: ScannerStream[]) =>
  `SELECT cve, MIN(ts) AS since ${findings(streams, ["cve", "ts", "rank", "score"])} WHERE cve IS NOT NULL AND ${HIGH_ROW} GROUP BY cve ORDER BY since DESC LIMIT ${LIST_LIMIT}`;

/** Each image once, from its finding and report rows alike; its workloads as `stream=most on one day`. */
export function imageListSql(streams: ScannerStream[], only?: string[]): string {
  const day = `ts / ${24 * HOUR_US}`;
  const rows = reports(streams, [
    "image",
    "source",
    "class_uid",
    "workload",
    "rank",
    "score",
    "scan_findings",
    "scan_time",
    "ts",
  ]);
  const scan = "MAX(scan_findings) AS scan_findings, MAX(scan_time) AS scan_time";
  // Apart by class: a report row without a cluster would count its workload a second time.
  const perWorkload = `SELECT image, source, ${day} AS day, class_uid, workload, MAX(ts) AS last, ${RATING}, ${scan} ${rows} WHERE image IS NOT NULL${onlyOf("image", only)} GROUP BY image, source, ${day}, class_uid, workload`;
  const perDay = `SELECT image, source, MAX(last) AS last, MAX(sev) AS sev, MAX(high) AS high, COUNT(workload) AS workloads, ${scan} FROM (${perWorkload}) AS per_workload GROUP BY image, source, day, class_uid`;
  return `SELECT image, MAX(last) AS last, last_value(source ORDER BY last) AS source, MAX(sev) AS worst, MAX(high) AS high, ${list("concat(source, '=', CAST(workloads AS VARCHAR))")} AS workloads, ${scan} FROM (${perDay}) AS per_day GROUP BY image ORDER BY high DESC, worst DESC, last DESC, image LIMIT ${LIST_LIMIT}`;
}

/** Affected packages per image; one installed in two versions counts twice. */
export const imagePackageSql = (streams: ScannerStream[], only?: string[]) =>
  `SELECT image, COUNT(*) AS packages FROM (SELECT image, package, installed ${findings(streams, ["image", "package", "installed"])} WHERE image IS NOT NULL${onlyOf("image", only)} GROUP BY image, package, installed) AS per_package GROUP BY image ORDER BY packages DESC, image LIMIT ${LIST_LIMIT}`;

/** CVEs per image by the rating they have on that image; a CVE in two packages counts once. */
export function imageSeveritySql(streams: ScannerStream[], only?: string[]): string {
  const sum = (n: number, name: string) => `SUM(CASE WHEN sev = ${n} THEN 1 ELSE 0 END) AS ${name}`;
  return `SELECT image, COUNT(*) AS cves, ${sum(4, "critical")}, ${sum(3, "high")}, ${sum(0, "not_rated")}, SUM(CASE WHEN sev < 3 THEN high ELSE 0 END) AS scored FROM (SELECT image, cve, ${RATING} ${findings(streams, ["image", "cve", "rank", "score"])} WHERE cve IS NOT NULL${onlyOf("image", only)} GROUP BY image, cve) AS per_cve GROUP BY image ORDER BY critical DESC, high DESC, scored DESC, cves DESC, image LIMIT ${LIST_LIMIT}`;
}

export const clusterSql = (streams: ScannerStream[]) =>
  `SELECT cluster AS clusters, image, MAX(ts) AS last ${reports(streams, ["cluster", "image", "ts"])} WHERE cluster IS NOT NULL AND image IS NOT NULL GROUP BY cluster, image ORDER BY last DESC LIMIT ${LIST_LIMIT}`;

/** Every package a CVE is in, per image and its clusters; `_now` is what the last 48 hours say. */
export const cveImagesSql = (streams: ScannerStream[], cutoff: number, cve: string) =>
  `SELECT image, MAX(ts) AS last, package, installed, ${LATEST_FIXED}, MAX(rank) AS sev, MAX(CASE WHEN ts >= ${cutoff} THEN rank END) AS sev_now, cluster AS clusters ${findings(streams, ["image", "ts", "package", "installed", "fixed", "rank", "cluster"], ` AND o2_vuln_cve = ${quoteString(cve)}`)} GROUP BY image, package, installed, cluster ORDER BY image LIMIT ${LIST_LIMIT}`;

export const imageFindingsSql = (streams: ScannerStream[], image: string) =>
  `SELECT cve, package, installed, ${LATEST_FIXED}, ${RATING}, MAX(score) AS score, MAX(link) AS link ${findings(streams, ["cve", "package", "installed", "fixed", "ts", "rank", "score", "link"], ` AND o2_vuln_image = ${quoteString(image)}`)} WHERE cve IS NOT NULL GROUP BY cve, package, installed ORDER BY high DESC, sev DESC, cve LIMIT ${LIST_LIMIT}`;

// ── Rows ────────────────────────────────────────────────────────────────────

type Hit = Record<string, unknown>;
const num = (v: unknown) => Number(v ?? 0) || 0;
const text = (v: unknown) => (v == null ? "" : String(v));
/** Anyone who can write to the stream sets the link, so only web addresses become one. */
const webLink = (v: unknown) => (/^https?:\/\//i.test(text(v)) ? text(v) : "");
const uniq = (xs: string[]) => [...new Set(xs)].sort();
/** Both the scanner's version lists and the server's joined lists are comma-separated. */
export const splitList = (v: unknown) =>
  uniq(
    text(v)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

/** Each scanner stream counts its own workloads: the highest per `stream=count`, added up. */
function totalWorkloads(v: unknown): number {
  const highest = new Map<string, number>();
  for (const item of splitList(v)) {
    const at = item.lastIndexOf("=");
    const source = item.slice(0, at);
    highest.set(source, Math.max(highest.get(source) ?? 0, num(item.slice(at + 1))));
  }
  return [...highest.values()].reduce((sum, n) => sum + n, 0);
}

export interface ClusterSeen {
  name: string;
  images?: number;
  /** When it last reported this, once that is more than 48 hours before the newest report. */
  goneSince?: number;
}
/** An image in two clusters counts in both, so these can add up to more than the CVE's images. */
export type ClusterCount = ClusterSeen & { images: number };

const goneSince = (last: number, cutoff: number) => (last < cutoff ? last : undefined);
/** Clusters at risk now lead, so a line that is cut never hides one behind a cluster that is gone. */
const byRisk = <T extends ClusterSeen>(clusters: T[]): T[] =>
  clusters.sort(
    (a, b) =>
      Number(!!a.goneSince) - Number(!!b.goneSince) ||
      (b.images ?? 0) - (a.images ?? 0) ||
      a.name.localeCompare(b.name),
  );
const seenClusters = (lastSeen: Map<string, number>, cutoff: number): ClusterSeen[] =>
  byRisk([...lastSeen].map(([name, last]) => ({ name, goneSince: goneSince(last, cutoff) })));

export const toCveClusters = (hits: Hit[], cutoff: number) =>
  new Map(
    hits.map((h): [string, ClusterCount[]] => {
      const clusters = splitList(h.clusters).map((item) => {
        const parts = item.split("=");
        const last = num(parts.pop());
        const images = num(parts.pop());
        return { name: parts.join("="), images, goneSince: goneSince(last, cutoff) };
      });
      return [text(h.cve), byRisk(clusters.filter((c) => c.name))];
    }),
  );

export interface CvePackage {
  name: string;
  images: number;
  fixed: string[];
}

/** The package in the most images first; of equals the shortest name, so glibc leads glibc-common. */
export const toCvePackages = (hits: Hit[]) =>
  new Map(
    hits.map((h): [string, CvePackage[]] => [
      text(h.cve),
      text(h.packages)
        .split("\n")
        .map((line) => line.split("\t"))
        .filter(([name]) => name)
        .map(([name, images, fixed]) => ({ name, images: num(images), fixed: splitList(fixed) }))
        .sort(
          (a, b) =>
            b.images - a.images || a.name.length - b.name.length || a.name.localeCompare(b.name),
        ),
    ]),
  );

export interface CveRow {
  id: string;
  title: string;
  link: string;
  sev: number;
  /** Counts as high in at least one image, whatever its highest rating is. */
  high: boolean;
  score: number;
  /** The main one first. */
  packages: CvePackage[];
  /** Every fixed version of any of its packages. */
  fixed: string[];
  images: number;
  clusters: ClusterCount[];
  last: number;
  gone: boolean;
  /** When it first became high or critical; null when it is not that now. */
  since: number | null;
  /** Already high or critical in the oldest reports we can see, so its real start is unknown. */
  sinceStart: boolean;
  isNew: boolean;
}

export interface ImageRow {
  id: string;
  critical: number;
  high: number;
  notRated: number;
  /** Not rated high or critical, but counted as high for their score. */
  scored: number;
  cves: number;
  packages: number;
  workloads: number;
  last: number;
  /** Null when the sender gave no scan time; `last` is then only when it last reported. */
  scannedAt: number | null;
  /** The stream of its newest row, which a case records as its event. */
  source: string;
  gone: boolean;
  /** False when a report says it found something and no finding row is here, so no count is shown. */
  counted: boolean;
  /** The report itself says it found nothing. */
  clean: boolean;
  /** The report lists findings, and none of them are here. */
  missing: boolean;
  clusters: ClusterSeen[];
}

export interface ClusterRow {
  id: string;
  last: number;
  images: number;
  /** Other clusters reported since, so its images left the current lists. */
  stopped: boolean;
}

/** What the list queries were built from; details reuse it so both read the same window. */
export interface VulnSnapshot {
  streams: ScannerStream[];
  start: number;
  end: number;
  newest: number;
  oldest: number;
  cutoff: number;
}

/** CVEs that count as high only for their score sort between high and medium. */
const weight = (r: { sev: number; high: boolean }) => (r.high ? Math.max(r.sev, 2.5) : r.sev);

export function toCveRows(
  hits: Hit[],
  firstHigh: Map<string, number>,
  snap: VulnSnapshot,
  now: number,
  clusters: Map<string, ClusterCount[]> = new Map(),
  packagesOf: Map<string, CvePackage[]> = new Map(),
): CveRow[] {
  return hits
    .map((h) => {
      const id = text(h.cve);
      const sev = num(h.sev);
      const score = num(h.score);
      // A CVE that was rated down since is no longer news, whatever its first rating was.
      const high = num(h.high) > 0;
      const since = high ? (firstHigh.get(id) ?? null) : null;
      const last = num(h.last);
      const sinceStart = since !== null && since < snap.oldest + BASELINE_US;
      const packages = packagesOf.get(id) ?? [];
      const title = text(h.title);
      return {
        id,
        // Some senders repeat the CVE id where they have no title.
        title: shortTitle(title, packages) === id ? "" : title,
        link: webLink(h.link),
        sev,
        high,
        score,
        packages,
        fixed: uniq(packages.flatMap((p) => p.fixed)),
        images: num(h.images),
        clusters: clusters.get(id) ?? [],
        last,
        gone: last < snap.cutoff,
        since,
        sinceStart,
        isNew: since !== null && !sinceStart && since > now - NEW_WINDOW_US,
      };
    })
    .sort(
      (a, b) =>
        Number(a.gone) - Number(b.gone) ||
        Number(b.isNew) - Number(a.isNew) ||
        weight(b) - weight(a) ||
        b.score - a.score ||
        b.images - a.images ||
        a.id.localeCompare(b.id),
    );
}

export function toImageRows(
  images: Hit[],
  severities: Hit[],
  clusters: Map<string, ClusterSeen[]>,
  cutoff: number,
  packages: Map<string, number> = new Map(),
): ImageRow[] {
  const bySeverity = new Map(severities.map((h) => [text(h.image), h]));
  return images
    .map((h) => {
      const id = text(h.image);
      const s = bySeverity.get(id);
      const last = num(h.last);
      const cves = num(s?.cves);
      const seenIn = clusters.get(id) ?? [];
      const now = seenIn.filter((c) => !c.goneSince);
      const clean = !cves && h.scan_findings != null && num(h.scan_findings) === 0;
      return {
        id,
        critical: num(s?.critical),
        high: num(s?.high),
        notRated: num(s?.not_rated),
        scored: num(s?.scored),
        cves,
        packages: packages.get(id) ?? 0,
        workloads: totalWorkloads(h.workloads),
        last,
        scannedAt: num(h.scan_time) || null,
        source: text(h.source),
        gone: last < cutoff,
        counted: cves > 0 || clean,
        clean,
        missing: !cves && num(h.scan_findings) > 0,
        // A cluster the image has left must not be named beside the ones it still runs in.
        clusters: now.length ? now : seenIn,
      };
    })
    .sort(
      (a, b) =>
        Number(a.gone) - Number(b.gone) ||
        b.critical - a.critical ||
        b.high - a.high ||
        b.scored - a.scored ||
        b.cves - a.cves ||
        a.id.localeCompare(b.id),
    );
}

export function toClusters(hits: Hit[], cutoff: number) {
  const rows = new Map<string, { last: number; images: Set<string> }>();
  const seen = new Map<string, Map<string, number>>();
  for (const h of hits) {
    const image = text(h.image);
    const last = num(h.last);
    const ofImage = seen.get(image) ?? new Map<string, number>();
    seen.set(image, ofImage);
    for (const name of splitList(h.clusters)) {
      ofImage.set(name, Math.max(ofImage.get(name) ?? 0, last));
      const row = rows.get(name) ?? { last: 0, images: new Set<string>() };
      row.last = Math.max(row.last, last);
      if (last >= cutoff) row.images.add(image);
      rows.set(name, row);
    }
  }
  const list: ClusterRow[] = [...rows]
    .map(([id, r]) => ({ id, last: r.last, images: r.images.size, stopped: r.last < cutoff }))
    .sort((a, b) => b.last - a.last || a.id.localeCompare(b.id));
  const byImage = new Map([...seen].map(([image, last]) => [image, seenClusters(last, cutoff)]));
  return { list, byImage };
}

const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Drops leading "package: " parts that the Package column already says, or that repeat. */
export function shortTitle(title: string, packages: CvePackage[]): string {
  const parts = title.split(": ");
  const known = new Set(packages.map((p) => plain(p.name)));
  while (
    parts.length > 1 &&
    (known.has(plain(parts[0])) || plain(parts[0]) === plain(parts[1]) || parts[0].includes("/"))
  )
    parts.shift();
  return parts.join(": ");
}

// ── One CVE's images ────────────────────────────────────────────────────────

export interface AffectedImage {
  image: string;
  clusters: ClusterSeen[];
  sev: number;
  last: number;
  gone: boolean;
  /** Packages that share an installed and a fixed version, on one line. */
  upgrades: { packages: string[]; installed: string; fixed: string[] }[];
}

export function toAffectedImages(hits: Hit[], cutoff: number): AffectedImage[] {
  const byImage = new Map<string, Hit[]>();
  for (const h of hits) {
    const id = text(h.image);
    byImage.set(id, [...(byImage.get(id) ?? []), h]);
  }
  return [...byImage]
    .map(([image, hitsOf]) => {
      const all = hitsOf.sort((a, b) => num(b.last) - num(a.last));
      const now = all.filter((h) => num(h.last) >= cutoff);
      const rows = now.length ? now : all;
      const upgrades = new Map<string, AffectedImage["upgrades"][number]>();
      const listed = new Set<string>();
      for (const h of rows) {
        const installed = text(h.installed);
        // Newest first: a package reported by several clusters keeps its newest fixed versions.
        const item = `${text(h.package)}|${installed}`;
        if (listed.has(item)) continue;
        listed.add(item);
        const fixed = splitList(h.fixed);
        const key = `${installed}|${fixed.join()}`;
        const u = upgrades.get(key) ?? { packages: [], installed, fixed };
        u.packages = uniq([...u.packages, text(h.package)]);
        upgrades.set(key, u);
      }
      const lastIn = new Map<string, number>();
      for (const h of all)
        for (const name of splitList(h.clusters))
          lastIn.set(name, Math.max(lastIn.get(name) ?? 0, num(h.last)));
      return {
        image,
        clusters: seenClusters(lastIn, cutoff),
        sev: Math.max(...rows.map((h) => num(now.length ? h.sev_now : h.sev))),
        last: Math.max(...rows.map((h) => num(h.last))),
        gone: !now.length,
        upgrades: [...upgrades.values()],
      };
    })
    .sort((a, b) => a.image.localeCompare(b.image));
}

export function countClusters(images: AffectedImage[]): ClusterCount[] {
  const counts = new Map<string, ClusterCount>();
  for (const c of images.flatMap((a) => a.clusters)) {
    const was = counts.get(c.name);
    // A cluster still at risk counts only the images it is at risk in, as its row does.
    if (!was || (was.goneSince && !c.goneSince)) counts.set(c.name, { ...c, images: 1 });
    else if (!c.goneSince || was.goneSince)
      counts.set(c.name, {
        ...was,
        images: was.images + 1,
        goneSince: c.goneSince && Math.max(c.goneSince, was.goneSince ?? 0),
      });
  }
  return byRisk([...counts.values()]);
}

// ── One image's upgrade plan ────────────────────────────────────────────────

export interface PackageCve {
  id: string;
  sev: number;
  high: boolean;
  score: number;
  link: string;
  fixed: string[];
}
export interface PackagePlan {
  key: string;
  name: string;
  installed: string;
  critical: number;
  high: number;
  /** Not rated high or critical, but counted as high for their score. */
  scored: number;
  notRated: number;
  /** Every fixed version the scanner lists for any of its CVEs. */
  fixed: string[];
  /** The lowest listed version that covers every CVE with a fix, when the versions let us tell. */
  target: string | null;
  /** CVEs with no fixed version, which `target` does not cover. */
  noFix: number;
  cves: PackageCve[];
}

/** x.y.z, and its v-prefixed form. Distribution versions need their own ordering, so they never match. */
const PLAIN_VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;
const VERSION_START = /^v?(\d+)\.(\d+)\.(\d+)/;
type Version = number[];
const parse = (v: string, form = PLAIN_VERSION): Version | null =>
  form.exec(v)?.slice(1).map(Number) ?? null;
const compare = (x: Version, y: Version) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
const sameLine = (x: Version, y: Version) => x[0] === y[0] && x[1] === y[1];

/** Past every fix on its own x.y line, or past every fix listed when that line has none. */
function covers(to: Version, fixes: string[]): boolean {
  const line = fixes.filter((f) => {
    const fix = parse(f, VERSION_START);
    return !!fix && sameLine(fix, to);
  });
  return (line.some((f) => parse(f)) ? line : fixes).every((f) => {
    const plain = parse(f);
    // 1.27.1 is past 1.27.0-rc.3, but whether 1.27.0 is depends on what the suffix means.
    const fix = plain ?? parse(f, VERSION_START);
    return !!fix && compare(to, fix) >= (plain ? 0 : 1);
  });
}

/** Whether a version is known to be the installed one or older, whatever its suffix. */
function notNewer(version: string, installed: string): boolean {
  const [to, from] = [parse(version, VERSION_START), parse(installed, VERSION_START)];
  if (version === installed || !to || !from) return version === installed;
  // One number with two suffixes needs the distribution's own ordering.
  return compare(to, from) < (parse(version) && parse(installed) ? 1 : 0);
}

/** The lowest listed version above the installed one that covers every CVE with a fix; else null. */
export function targetVersion(installed: string, fixes: string[][]): string | null {
  const fixable = fixes.filter((f) => f.length);
  const listed = uniq(fixable.flat());
  // The scanner names one and the same version for every CVE, so there is nothing to work out.
  if (listed.length === 1) return notNewer(listed[0], installed) ? null : listed[0];
  const from = parse(installed);
  if (!from) return null;
  const [best] = listed
    .flatMap((name) => {
      const to = parse(name);
      return to && compare(to, from) > 0 && fixable.every((f) => covers(to, f))
        ? [{ name, to }]
        : [];
    })
    .sort((x, y) => compare(x.to, y.to));
  return best?.name ?? null;
}

/** The x.y lines an upgrade leaves and enters, so a larger step is visible; null within one line. */
export function lineMove(installed: string, target: string): { from: string; to: string } | null {
  const [from, to] = [parse(installed), parse(target)];
  if (!from || !to || sameLine(from, to)) return null;
  return { from: `${from[0]}.${from[1]}`, to: `${to[0]}.${to[1]}` };
}

export function toPackagePlans(hits: Hit[]): PackagePlan[] {
  const byPackage = new Map<string, Hit[]>();
  for (const h of hits) {
    const key = `${text(h.package)} ${text(h.installed)}`;
    byPackage.set(key, [...(byPackage.get(key) ?? []), h]);
  }
  return [...byPackage]
    .map(([key, rows]) => {
      const cves = rows
        .map((h) => ({
          id: text(h.cve),
          sev: num(h.sev),
          high: num(h.high) > 0,
          score: num(h.score),
          link: webLink(h.link),
          fixed: splitList(h.fixed),
        }))
        .sort((a, b) => weight(b) - weight(a) || b.score - a.score || a.id.localeCompare(b.id));
      const rated = (sev: number) => cves.filter((c) => c.sev === sev).length;
      const installed = text(rows[0].installed);
      return {
        key,
        name: text(rows[0].package),
        installed,
        critical: rated(4),
        high: rated(3),
        scored: cves.filter((c) => c.high && c.sev < 3).length,
        notRated: cves.filter((c) => !c.high && !c.sev).length,
        fixed: uniq(cves.flatMap((c) => c.fixed)),
        target: targetVersion(
          installed,
          cves.map((c) => c.fixed),
        ),
        noFix: cves.filter((c) => !c.fixed.length).length,
        cves,
      };
    })
    .sort(
      (a, b) =>
        b.critical - a.critical ||
        b.high - a.high ||
        b.scored - a.scored ||
        b.notRated - a.notRated ||
        a.key.localeCompare(b.key),
    );
}

export const isSerious = (p: PackagePlan) => p.critical + p.high + p.scored > 0;

/** What a target does, in the words the page and the copied plan share. */
export function targetNotes(t: TranslateFn, p: PackagePlan): I18nText[] {
  const move = p.target ? lineMove(p.installed, p.target) : null;
  const n = p.cves.length;
  return [
    ...(move ? [t("siem.vulnerabilities.plan.move", move)] : []),
    ...(p.target
      ? [
          p.noFix
            ? t("siem.vulnerabilities.plan.coversSome", { n: n - p.noFix, total: n })
            : t("siem.vulnerabilities.plan.covers", { n }, n),
        ]
      : []),
    ...(p.noFix && p.fixed.length
      ? [t("siem.vulnerabilities.plan.noFixCount", { n: p.noFix }, p.noFix)]
      : []),
  ];
}

export interface PlanInput {
  image: string;
  workloads: number;
  clusters: string[];
  scannedAt: number | null;
  last: number;
  packages: PackagePlan[];
  /** The image on this page, where the full list is. */
  url: string;
}

/** Longer version lists are counted, because the page shows them in full. */
const MAX_LISTED_VERSIONS = 4;

/** The plan as text for a ticket or a case note, cut to `limit` with what is left out said in it. */
export function planText(t: TranslateFn, input: PlanInput, limit = MAX_NOTE_CHARS): string {
  const p = "siem.vulnerabilities.plan";
  const versions = (fixed: string[]) =>
    !fixed.length
      ? t(`${p}.noFix`)
      : fixed.length > MAX_LISTED_VERSIONS
        ? t(`${p}.manyVersions`, { n: fixed.length }, fixed.length)
        : fixed.join(", ");
  const tally = (x: PackagePlan) =>
    [
      x.critical ? t(`${p}.critical`, { n: x.critical }) : "",
      x.high ? t(`${p}.high`, { n: x.high }) : "",
      x.scored ? t(`${p}.scored`, { n: x.scored }) : "",
    ]
      .filter(Boolean)
      .join(", ");

  const serious = input.packages.filter(isSerious);
  const shown = serious.length ? serious : input.packages;
  const packageLines = shown.map((x) => {
    const n = x.cves.length;
    const all = x.target ? "" : t(`${p}.cves`, { n }, n);
    const notes = [...targetNotes(t, x), all, tally(x)].filter(Boolean).join("; ");
    return `- ${x.name} ${x.installed} -> ${x.target ?? versions(x.fixed)} (${notes})`;
  });
  const critical = new Map<string, string>();
  for (const x of shown)
    for (const c of x.cves)
      if (c.sev === 4 && !critical.has(c.id))
        critical.set(
          c.id,
          `- ${c.id} ${x.name}: ${versions(c.fixed)}${c.link ? ` ${c.link}` : ""}`,
        );
  const cveLines = [...critical.values()];

  const head = [
    imageCaseTitle(input.image),
    [
      input.workloads
        ? t("siem.vulnerabilities.workloads", { n: input.workloads }, input.workloads)
        : "",
      input.clusters.join(", "),
      t(`${p}.${input.scannedAt ? "scanned" : "reported"}`, {
        time: `${formatInTimeZone(new Date((input.scannedAt ?? input.last) / 1000), "UTC", "MMM d, HH:mm")} UTC`,
      }),
    ]
      .filter(Boolean)
      .join(" · "),
    "",
    t(`${p}.${serious.length ? "first" : "all"}`, { n: shown.length }, shown.length),
  ];
  const tail = ["", t(`${p}.link`, { url: input.url }), t(`${p}.after`)];
  const build = (packages: number, cves: number) => {
    const left = input.packages.length - packages;
    return [
      ...head,
      ...packageLines.slice(0, packages),
      ...(left ? [t(`${p}.morePackages`, { n: left }, left)] : []),
      ...(cves ? ["", t(`${p}.criticalCves`), ...cveLines.slice(0, cves)] : []),
      ...(cves < cveLines.length
        ? [t(`${p}.moreCves`, { n: cveLines.length - cves }, cveLines.length - cves)]
        : []),
      ...tail,
    ].join("\n");
  };
  // The packages are the work, so the advisory lines go first when both do not fit.
  let packages = packageLines.length;
  let cves = cveLines.length;
  while (cves > 0 && build(packages, cves).length > limit) cves--;
  while (packages > 0 && build(packages, cves).length > limit) packages--;
  return build(packages, cves);
}

// ── The image's case ────────────────────────────────────────────────────────

const CASE_TITLE_PREFIX = "Rebuild ";
/** A case is found again by this title, so it is never translated and a long one keeps its tag. */
export const imageCaseTitle = (image: string) =>
  CASE_TITLE_PREFIX + image.slice(CASE_TITLE_PREFIX.length - MAX_TITLE_CHARS);
