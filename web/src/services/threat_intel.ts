// Copyright 2026 OpenObserve Inc.

// Intel tables are ordinary enrichment tables, so one added elsewhere shows up when its name marks it as intel.

import analytics from "@/services/product_analytics";
import jsTransformService from "@/services/jstransform";
import { runSql } from "@/composables/security/useSecurityStreamPlans";
import streamService from "@/services/stream";
import securityIntel, { classifyValues, type ListWriteResponse } from "@/services/securityIntel";
import {
  indicatorCell,
  indicatorsToCsv,
  isBlankRow,
  isIntelTable,
  rowColumns,
  rowToIndicator,
  type Indicator,
} from "@/utils/security/intel";

export interface IntelTable {
  name: string;
  /** Rows, per stream stats; stats lag uploads, so this can read 0 briefly. */
  docs: number;
  createdAt: number | null;
  /** Latest feed-URL job status, when the table is fed from a URL. */
  feed: { status: string; error: string | null } | null;
  /** Feed status could not be fetched, so the list may be a feed and must not be written. */
  feedUnknown: boolean;
}

/** Most rows read from one table. Past this the page says the list is partial. */
export const INTEL_READ_LIMIT = 10_000;

/** Rows one Security page read asks for; the server caps a page at this. */
export const INTEL_PAGE_SIZE = 500;

/** A list read past this is reported unread instead of holding the whole page on loading. */
export const INTEL_READ_TIMEOUT_MS = 30_000;

export interface ReadTableOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

const threatIntel = {
  async listTables(orgId: string, signal?: AbortSignal): Promise<IntelTable[]> {
    try {
      const { data } = await within(
        (s) => securityIntel.listLists(orgId, s),
        INTEL_READ_TIMEOUT_MS,
        signal,
      );
      const found: unknown = data?.lists;
      // An answer that is not a list of named lists is unread, not an org with no lists.
      if (!Array.isArray(found) || found.some((list) => typeof list?.name !== "string")) {
        throw new Error("The threat-intel list inventory was malformed");
      }
      return found.map((list) => {
        const feed =
          typeof list.feed?.status === "string"
            ? { status: list.feed.status, error: list.feed.error ?? null }
            : null;
        return {
          name: list.name,
          docs: Number(list.docs ?? 0),
          createdAt: list.created_at ?? null,
          feed,
          // Only an explicit answer makes a list hand-kept; anything else may still be a feed.
          feedUnknown: list.feed_unknown !== false || (list.feed !== null && feed === null),
        };
      });
    } catch (e: any) {
      // A server without the Security list route still serves the lists as enrichment tables.
      if (e?.response?.status !== 404) throw e;
    }
    return listEnrichmentTables(orgId, signal);
  },

  /** Asks the server, not the page's inventory, which a failed or pending load leaves empty. */
  async tableExists(orgId: string, table: string): Promise<boolean> {
    const res = await streamService.nameList(orgId, "enrichment_tables", false, -1, -1, table);
    return (res.data?.list ?? []).some((s: any) => s.name === table);
  },

  /** Uncached, since the result cache is not invalidated when a table is replaced. */
  async readTable(
    orgId: string,
    table: string,
    { signal, timeoutMs = INTEL_READ_TIMEOUT_MS }: ReadTableOptions = {},
  ): Promise<IntelTableRead> {
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    const aborted = new Promise<never>((_resolve, reject) =>
      ctrl.signal.addEventListener("abort", () => reject(abortError()), { once: true }),
    );
    aborted.catch(() => {});
    try {
      return await Promise.race([readTableWithin(orgId, table, ctrl.signal), aborted]);
    } catch (e) {
      throw ctrl.signal.aborted ? abortError() : e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      // Cancels whatever is still running when one step failed; a no-op once all completed.
      stop();
    }
  },

  /** Replaces the whole list with these indicators; only an import the user confirmed may do this. */
  replaceList(orgId: string, table: string, indicators: Omit<Indicator, "table">[]) {
    return uploadCsv(orgId, table, indicatorsToCsv(indicators), false).then((res) => {
      analytics.track("security_intel_indicators_uploaded", {
        count: indicators.length,
        append: false,
      });
      return res;
    });
  },

  /** The server appends to the stored list under its lock and skips indicators it already holds. */
  async addIndicators(
    orgId: string,
    table: string,
    indicators: Omit<Indicator, "table">[],
  ): Promise<ListWriteResponse> {
    const { data } = await securityIntel.addIndicators(orgId, table, indicators);
    analytics.track("security_intel_indicators_uploaded", { count: data.added, append: true });
    return data;
  },

  /** Registers a CSV feed; the server fetches it in the background. */
  importUrl(orgId: string, table: string, url: string, append: boolean) {
    return jsTransformService
      .create_enrichment_table_from_url(orgId, table, url, append, false, false, false, true)
      .then((res) => {
        analytics.track("security_intel_feed_imported", { append });
        return res;
      });
  },

  /** The server drops the matching rows from the stored list, keeping its other rows and columns. */
  async removeIndicator(
    orgId: string,
    target: Pick<Indicator, "type" | "indicator" | "table">,
  ): Promise<{ removed: number }> {
    let data: ListWriteResponse;
    try {
      ({ data } = await securityIntel.removeIndicators(orgId, target.table, [target]));
    } catch (e: any) {
      if (e?.response?.status === 404) throw new RemoveRefused("notFound");
      throw e;
    }
    analytics.track("security_intel_indicator_removed", { count: data.removed });
    return { removed: data.removed };
  },
};

/** The enrichment-table listing older servers answer with; it needs the enrichment-table read grant. */
async function listEnrichmentTables(orgId: string, signal?: AbortSignal): Promise<IntelTable[]> {
  const [streams, jobs] = await Promise.all([
    within(
      (s) =>
        streamService.nameList(orgId, "enrichment_tables", false, -1, -1, "", "", false, {
          signal: s,
        }),
      INTEL_READ_TIMEOUT_MS,
      signal,
    ),
    // Feed status is optional for reading, so a failed, stalled or malformed answer only marks it unknown.
    within(
      (s) => jsTransformService.get_all_enrichment_table_statuses(orgId, s),
      INTEL_READ_TIMEOUT_MS,
      signal,
    ).then(
      (res) => {
        const data = res?.data;
        return data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, any[]>)
          : null;
      },
      () => null,
    ),
  ]);
  if (signal?.aborted) throw abortError();
  return (streams.data?.list ?? [])
    .filter((s: any) => isIntelTable(String(s.name)))
    .map((s: any) => {
      const tableJobs = Array.isArray(jobs?.[s.name]) ? jobs![s.name] : [];
      const latest = [...tableJobs].sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))[0];
      return {
        name: String(s.name),
        docs: Number(s.stats?.doc_num ?? 0),
        createdAt: s.stats?.created_at ? Number(s.stats.created_at) : null,
        feed: latest
          ? { status: String(latest.status ?? ""), error: latest.error_message ?? null }
          : null,
        feedUnknown: jobs === null,
      };
    });
}

async function readTableWithin(
  orgId: string,
  table: string,
  signal: AbortSignal,
): Promise<IntelTableRead> {
  let paged: { raw: Record<string, unknown>[]; total: number | null };
  try {
    paged = await readPages(orgId, table, signal);
  } catch (e: any) {
    // An older server has no GET on this path (404) or only its POST (405); any other answer is real.
    if (![404, 405].includes(e?.response?.status)) throw e;
    return readTableBySearch(orgId, table, signal);
  }
  return summarize(orgId, table, paged.raw, paged.total, paged.total !== null, signal);
}

/** Pages through the Security read route, which needs no enrichment-table grant, up to the read limit. */
async function readPages(
  orgId: string,
  table: string,
  signal: AbortSignal,
): Promise<{ raw: Record<string, unknown>[]; total: number | null }> {
  const raw: Record<string, unknown>[] = [];
  let first: number | null = null;
  let version: number | null = null;
  for (;;) {
    const limit = Math.min(INTEL_PAGE_SIZE, INTEL_READ_LIMIT - raw.length);
    const { data } = await securityIntel.readIndicators(
      orgId,
      table,
      { offset: raw.length, limit },
      signal,
    );
    const total = data?.total;
    // A page that is not a count, rows and a version is unread, so the list must not pass as verified.
    if (
      typeof total !== "number" ||
      !Number.isInteger(total) ||
      total < 0 ||
      !Array.isArray(data?.rows) ||
      typeof data?.version !== "number"
    ) {
      return { raw, total: null };
    }
    // Offsets only line up while the list holds still; a same-size replace changes only the version.
    if (first !== null && (total !== first || data.version !== version)) {
      return { raw, total: null };
    }
    first = total;
    version = data.version;
    raw.push(...data.rows);
    // A list that shrank between pages stops short of its count, which marks the read incomplete.
    if (!data.rows.length || raw.length >= Math.min(total, INTEL_READ_LIMIT)) break;
  }
  return { raw, total: first };
}

/** The read older servers answer, through search on the enrichment table itself. */
async function readTableBySearch(
  orgId: string,
  table: string,
  signal: AbortSignal,
): Promise<IntelTableRead> {
  // The window spans all time, so the page's counts and the room left under the cap miss no row.
  const end = Date.now() * 1000 + 3_600_000_000;
  const name = `"${table.replace(/"/g, '""')}"`;
  const run = (sql: string, size: number) =>
    runSql(orgId, sql, 1_000_000, end, size, {
      pageType: "enrichment_tables",
      useCache: false,
      signal,
    });
  const [rows, count] = await Promise.all([
    run(`SELECT * FROM ${name}`, INTEL_READ_LIMIT),
    run(`SELECT COUNT(*) AS zo_n FROM ${name}`, 1),
  ]);
  const raw: Record<string, unknown>[] = rows.hits;
  const whole = !rows.partial && !count.partial && !rows.functionError && !count.functionError;
  // COUNT(*) over an empty table can return no row; trust that only when both reads are whole.
  const counted = !count.hits.length && !raw.length && whole ? 0 : count.hits[0]?.zo_n;
  return summarize(orgId, table, raw, counted, whole, signal);
}

async function summarize(
  orgId: string,
  table: string,
  raw: Record<string, unknown>[],
  counted: unknown,
  whole: boolean,
  signal: AbortSignal,
): Promise<IntelTableRead> {
  const classified = await classifyValues(
    orgId,
    raw.map((row) => (isBlankRow(row) ? "" : indicatorCell(row))),
    signal,
  );
  const indicators: Indicator[] = [];
  let skipped = 0;
  let blank = 0;
  raw.forEach((row, index) => {
    if (isBlankRow(row)) {
      blank += 1;
      return;
    }
    const parsed = rowToIndicator(row, table, classified[index] ?? null);
    if (parsed) indicators.push(parsed);
    else skipped += 1;
  });
  const columns = rowColumns(raw);
  const countKnown = typeof counted === "number" && Number.isInteger(counted) && counted >= 0;
  return {
    raw,
    indicators,
    rowCount: countKnown ? counted : raw.length,
    complete: countKnown && whole && counted === raw.length,
    truncated: countKnown && raw.length >= INTEL_READ_LIMIT && counted > raw.length,
    skipped,
    blank,
    columns,
    hasIndicatorColumn: columns.some((c) => ["indicator", "ioc", "value"].includes(c)),
  };
}

function abortError() {
  return new DOMException("The search was aborted", "AbortError");
}

/** Runs `task`, aborting its request and rejecting once `ms` pass or `signal` aborts. */
function within<T>(
  task: (signal: AbortSignal) => Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError());
  const ctrl = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      finish();
    };
    const fail = (e: unknown) =>
      settle(() => {
        ctrl.abort();
        reject(e);
      });
    const onAbort = () => fail(abortError());
    const timer = setTimeout(
      () => fail(new DOMException("The request timed out", "TimeoutError")),
      ms,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    task(ctrl.signal).then((value) => settle(() => resolve(value)), fail);
  });
}

function uploadCsv(orgId: string, table: string, csv: string, append: boolean) {
  const form = new FormData();
  form.append("file", new Blob([csv], { type: "text/csv" }), `${table}.csv`);
  return jsTransformService.create_enrichment_table(orgId, table, form, append, true);
}

export class RemoveRefused extends Error {
  constructor(public readonly reason: "notFound") {
    super(reason);
  }
}

export interface IntelTableRead {
  /** Rows exactly as stored (including `_timestamp`). */
  raw: Record<string, unknown>[];
  indicators: Indicator[];
  /** True row count of the table, from COUNT(*); the rows read when the count is unknown. */
  rowCount: number;
  /** Both searches finished whole and the count matches the rows read, so the page saw every row. */
  complete: boolean;
  /** The read stopped at the row limit of a table known to hold more. */
  truncated: boolean;
  /** Non-blank rows that are not a recognisable indicator. */
  skipped: number;
  /** Empty rows, as left by an emptied list. */
  blank: number;
  columns: string[];
  hasIndicatorColumn: boolean;
}

export default threatIntel;
