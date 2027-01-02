// Copyright 2026 OpenObserve Inc.

import { hashKey, queryOptions } from "@tanstack/vue-query";
import { orgKey } from "@/composables/query/keys";
import {
  LIVE_STALE_TIME,
  MEDIUM_STALE_TIME,
  SESSION_STALE_TIME,
} from "@/composables/query/cachePolicy";
import { createLimiter, runSql } from "@/composables/security/useSecurityStreamPlans";
import alerts from "@/services/alerts";
import { alertKeys } from "@/services/alerts.querykeys";
import securitySources from "@/services/securitySources";
import { fetchSecuritySources } from "@/services/securitySources.queries";
import { hasNotificationTarget } from "@/utils/alerts/deliveryTarget";
import {
  HISTORY_US,
  LIST_LIMIT,
  SEEN_WINDOW_US,
  VULN_DETECTION,
  VULN_PACK,
  clusterSql,
  cveClusterSql,
  cveImagesSql,
  cveListSql,
  cvePackageSql,
  firstHighSql,
  goneSql,
  hasFindings,
  hasImages,
  imageFindingsSql,
  imageListSql,
  imagePackageSql,
  imageSeveritySql,
  summarySql,
  toAffectedImages,
  toClusters,
  toCveClusters,
  toCvePackages,
  toCveRows,
  toImageRows,
  toPackagePlans,
  type AffectedImage,
  type ClusterCount,
  type ClusterRow,
  type ClusterSeen,
  type CveRow,
  type ImageRow,
  type PackagePlan,
  type Scope,
  type ScannerStream,
  type VulnSnapshot,
} from "@/utils/security/vulnerabilities";

export const vulnerabilityKeys = {
  all: (org: string) => orgKey(org, "security", "vulnerabilities"),
  page: (org: string) => orgKey(org, "security", "vulnerabilities", "page"),
  gone: (org: string, at: number) => orgKey(org, "security", "vulnerabilities", "gone", at),
  cve: (org: string, id: string, at: number) =>
    orgKey(org, "security", "vulnerabilities", "cve", id, at),
  image: (org: string, id: string, scope: Scope, at: number) =>
    orgKey(org, "security", "vulnerabilities", "image", id, scope, at),
};

export interface VulnLists {
  cves: CveRow[];
  images: ImageRow[];
  clusters: ClusterRow[];
  /** The clusters by CVE and by image, with those of rows this scope does not list. */
  seenIn: { cves: Map<string, ClusterCount[]>; images: Map<string, ClusterSeen[]> };
  /** An answer reached its limit, so rows are missing. */
  capped: boolean;
  /** The engine answered with part of the data. */
  partial: boolean;
}

/** `none`: no scanner is attached, or nothing came since. `quiet`: rows exist, but none in the window the page reads. */
export type VulnPage =
  | { state: "none" | "quiet"; snapshot: null; lists: null }
  | { state: "ready"; snapshot: VulnSnapshot; lists: VulnLists };

const isPartial = (a: { partial: boolean; functionError: string }) =>
  a.partial || !!a.functionError;

export interface VulnDetail<T> {
  rows: T[];
  /** Rows are missing, so nothing may be said about "all" of them. */
  incomplete: boolean;
}

async function readDetail<T>(
  org: string,
  [start, end]: [start: number, end: number],
  sql: string,
  toRows: (hits: Record<string, unknown>[]) => T[],
  signal: AbortSignal,
): Promise<VulnDetail<T>> {
  const answer = await runSql(org, sql, start, end, LIST_LIMIT, { signal });
  return {
    rows: toRows(answer.hits),
    incomplete: isPartial(answer) || answer.hits.length >= LIST_LIMIT,
  };
}

/** True for the same read of another snapshot: the key ends with the snapshot's time. */
const sameRead = (a: readonly unknown[] | undefined, b: readonly unknown[]) =>
  !!a && hashKey(a.slice(0, -1)) === hashKey(b.slice(0, -1));

/** The streams a scanner's pack is attached to, as far as the reader may see them. */
async function scannerStreams(org: string): Promise<ScannerStream[]> {
  const { streams } = await fetchSecuritySources(org);
  const attached = streams.filter((s) => s.setting?.pack_id === VULN_PACK);
  const read = await Promise.all(
    attached.map(async ({ name }) => {
      // Deleted since the list was read: it has nothing to add, and must not fail the other streams.
      const { data } = await securitySources.schema(org, name).catch((e) => {
        if (e?.response?.status === 404) return { data: null };
        throw e;
      });
      const fields: { name: string }[] = data?.schema ?? data?.fields ?? [];
      return { name, columns: new Set(fields.map((f) => String(f.name))) };
    }),
  );
  return read.filter(hasImages);
}

async function readSnapshot(
  org: string,
  signal: AbortSignal,
): Promise<VulnSnapshot | "none" | "quiet"> {
  const streams = await scannerStreams(org);
  if (!streams.length) return "none";
  const end = Date.now() * 1000;
  const start = end - HISTORY_US;
  const summary = await runSql(org, summarySql(streams), start, end, 1, { signal });
  // Every other read is cut at its newest time, so part of an answer is worse than none.
  if (isPartial(summary)) throw new Error(summary.functionError || "partial summary");
  const { hits } = summary;
  const newest = Number(hits[0]?.newest ?? 0);
  if (!newest) return "quiet";
  return {
    streams,
    start,
    end,
    newest,
    oldest: Number(hits[0].oldest),
    cutoff: newest - SEEN_WINDOW_US,
  };
}

async function readLists(
  org: string,
  snap: VulnSnapshot,
  scope: Scope,
  signal: AbortSignal,
): Promise<VulnLists> {
  const { streams, cutoff, start, end } = snap;
  const limit = createLimiter();
  const run = (sql: string, from = start) =>
    limit(() => runSql(org, sql, from, end, LIST_LIMIT, { signal }));
  const gone = scope === "gone";
  const from = gone ? start : cutoff;
  const withFindings = streams.some(hasFindings);
  const named = await Promise.all([
    gone ? run(goneSql(streams, "image", cutoff)) : undefined,
    gone && withFindings ? run(goneSql(streams, "cve", cutoff)) : undefined,
  ]);
  const [goneImages, goneCves] = named.map((a) => a?.hits.map((h) => String(h.image ?? h.cve)));
  const answers = await Promise.all([
    run(imageListSql(streams, goneImages), from),
    run(clusterSql(streams)),
    // A stream that only has reports names no CVE yet.
    ...(withFindings
      ? [
          run(cveListSql(streams, goneCves), from),
          run(firstHighSql(streams)),
          run(imageSeveritySql(streams, goneImages), from),
          run(imagePackageSql(streams, goneImages), from),
          run(cveClusterSql(streams, cutoff, scope), from),
          run(cvePackageSql(streams, goneCves), from),
        ]
      : []),
  ]);
  const all = [...answers, ...named.filter((a) => !!a)];
  const [
    images,
    clusterHits,
    cves = [],
    firstHigh = [],
    severities = [],
    packageCounts = [],
    cveClusters = [],
    cvePackages = [],
  ] = answers.map((a) => a.hits);
  const clusters = toClusters(clusterHits, cutoff);
  const seenIn = { cves: toCveClusters(cveClusters, cutoff), images: clusters.byImage };
  const since = new Map(firstHigh.map((h) => [String(h.cve), Number(h.since)]));
  const packages = new Map(packageCounts.map((h) => [String(h.image), Number(h.packages)]));
  return {
    cves: toCveRows(cves, since, snap, end, seenIn.cves, toCvePackages(cvePackages)),
    images: toImageRows(images, severities, seenIn.images, cutoff, packages),
    clusters: clusters.list,
    seenIn,
    capped: all.some((a) => a.hits.length >= LIST_LIMIT),
    partial: all.some(isPartial),
  };
}

/** The attached streams, how fresh they are, and what was reported in their last 48 hours. */
export const vulnerabilitiesQuery = (org: string) =>
  queryOptions({
    queryKey: vulnerabilityKeys.page(org),
    queryFn: async ({ signal }): Promise<VulnPage> => {
      const snapshot = await readSnapshot(org, signal);
      if (typeof snapshot === "string") return { state: snapshot, snapshot: null, lists: null };
      return {
        state: "ready",
        snapshot,
        lists: await readLists(org, snapshot, "current", signal),
      };
    },
    staleTime: MEDIUM_STALE_TIME,
  });

export interface VulnDetection {
  id: string;
  folderId: string;
  enabled: boolean;
  hasDestination: boolean;
}

/** The detection setup made, or null before it exists; under the alerts key, so an edit there refreshes it. */
export const vulnDetectionQuery = (org: string) =>
  queryOptions({
    queryKey: [...alertKeys.dependencies(org), VULN_DETECTION],
    queryFn: async (): Promise<VulnDetection | null> => {
      const args = [1, 100, "name", false, "", org, undefined, VULN_DETECTION, "", true] as const;
      const { data } = await alerts.listByFolderId(...args, { silentForbidden: true });
      const row = (data?.list ?? []).find(
        (a: { name?: string; context_attributes?: Record<string, string> }) =>
          a.name === VULN_DETECTION && a.context_attributes?.siem_builtin === "vulnerabilities",
      );
      return row
        ? {
            id: String(row.alert_id),
            folderId: String(row.folder_id),
            enabled: !!row.enabled,
            hasDestination: hasNotificationTarget(row),
          }
        : null;
    },
    staleTime: LIVE_STALE_TIME,
  });

/** What was not reported for 48 hours; read only when asked for. */
export const goneVulnerabilitiesQuery = (org: string, snap: VulnSnapshot | null) => {
  const queryKey = vulnerabilityKeys.gone(org, snap?.end ?? 0);
  return queryOptions({
    queryKey,
    queryFn: ({ signal }) => readLists(org, snap!, "gone", signal),
    staleTime: SESSION_STALE_TIME,
    placeholderData: (previous, query) =>
      sameRead(query?.queryKey, queryKey) ? previous : undefined,
  });
};

export const cveImagesQuery = (org: string, snap: VulnSnapshot | null, cve: string) => {
  const queryKey = vulnerabilityKeys.cve(org, cve, snap?.end ?? 0);
  return queryOptions({
    queryKey,
    queryFn: ({ signal }): Promise<VulnDetail<AffectedImage>> => {
      const { streams, cutoff, start, end } = snap!;
      const sql = cveImagesSql(streams, cutoff, cve);
      return readDetail(org, [start, end], sql, (hits) => toAffectedImages(hits, cutoff), signal);
    },
    staleTime: SESSION_STALE_TIME,
    placeholderData: (previous, query) =>
      sameRead(query?.queryKey, queryKey) ? previous : undefined,
  });
};

export const imagePackagesQuery = (
  org: string,
  snap: VulnSnapshot | null,
  image: string,
  scope: Scope,
) => {
  const queryKey = vulnerabilityKeys.image(org, image, scope, snap?.end ?? 0);
  return queryOptions({
    queryKey,
    queryFn: ({ signal }): Promise<VulnDetail<PackagePlan>> => {
      const { streams, cutoff, start, end } = snap!;
      const from = scope === "current" ? cutoff : start;
      return readDetail(org, [from, end], imageFindingsSql(streams, image), toPackagePlans, signal);
    },
    staleTime: SESSION_STALE_TIME,
    placeholderData: (previous, query) =>
      sameRead(query?.queryKey, queryKey) ? previous : undefined,
  });
};
