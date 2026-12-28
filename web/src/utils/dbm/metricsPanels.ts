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

/**
 * Panel builders for the DBM **Metrics** tab.
 *
 * Every chart is a self-querying dashboard panel (version 2) rendered through
 * `PanelSchemaRenderer` — the same engine dashboards use — so this tab costs no
 * `db_monitoring` endpoint at all.
 *
 * Two sources, two rule sets:
 *
 *  • FEATURED panels are composed from `DBM_INSTANCE_METRICS`, the catalog the
 *    instance-health sweep reads, because the catalog knows what metric
 *    metadata cannot say: `postgresql_backends` is a level (the generic rule
 *    set would rate it into "connections per second"), `mysql_threads` needs
 *    `kind="connected"`, and MySQL's buffer-pool counters OVERLAP
 *    (`read_requests` includes the misses), so its cache-hit ratio must be
 *    `1 - reads/read_requests` — the naive hits/(hits+reads) understates the
 *    ratio on exactly the disk-bound instances the chart exists to surface.
 *  • The engine GROUPS chart every remaining `postgresql_*` / `mysql_*` stream
 *    through the metrics explorer's rule set (`buildPromqlSeed`), ordered by
 *    triage relevance rather than the alphabet.
 *
 * Scope travels as PromQL label matchers spliced into each query, using the
 * receiver label names the catalog pins. MySQL metrics carry no database
 * label, so a namespace scope narrows only the Postgres panels — the same
 * asymmetry the instance-health sweep has.
 */

import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import {
  DBM_INSTANCE_METRICS,
  cacheCountersOverlap,
  identityColumnFor,
  metricSystemFor,
  normalizeInstanceHost,
  type DbmMetricRole,
  type DbmMetricSpec,
} from "@/utils/dbm/instanceMetrics";
import {
  buildMetricCards,
  operandStreamsOf,
  type MetricCard,
  type MetricStream,
} from "@/utils/metrics/metricFamily";
import { buildPromqlSeed } from "@/utils/metrics/metricPanelSeed";
import { escapeRegExp, promqlEscape } from "@/utils/query/promQLUtils";

/** The scope the panels narrow to — the same three dimensions every DBM tab carries. */
export interface DbmMetricsScope {
  system?: string | null;
  instance?: string | null;
  namespace?: string | null;
}

/** A stream's queryable column names; null or empty is unknown, and an unknown set gates nothing. */
export type DbmStreamColumns = ReadonlySet<string> | null;

export interface DbmMetricPanelEntry {
  /** Unique within the tab: `system:role` for featured, the stream name for groups. */
  key: string;
  title: I18nText;
  /** Tooltip line: the exact metric id(s), plus exporter help when it says more. */
  help: string;
  /** A self-querying version-2 panel schema for PanelSchemaRenderer. */
  schema: Record<string, any>;
}

export interface DbmMetricsSections {
  /** The curated triage roles, catalog-backed, in reading order. */
  featured: DbmMetricPanelEntry[];
  /** Everything else the DB receivers ship, grouped by engine. */
  groups: Array<{ system: string; panels: DbmMetricPanelEntry[] }>;
}

/** The dimensions the load chart can stack by — all columns on the activity samples. */
export const DBM_LOAD_BREAKDOWNS = ["waitEvent", "query", "database", "user"] as const;
export type DbmLoadBreakdown = (typeof DBM_LOAD_BREAKDOWNS)[number];

/** Mirrors `dbmShared.ts` — the stream every server-vantage record lands in. */
export const DBM_SERVER_STREAM = "_o2_dbm_server";

/** Typed, so COALESCE, substr and LIKE over a column the stream lacks still plan. */
const ABSENT_COLUMN_SQL = "CAST(NULL AS VARCHAR)";

/** Metric-stream prefix → the engine whose receiver writes it. */
const PREFIX_TO_SYSTEM: ReadonlyArray<[string, string]> = [
  ["postgresql_", "postgresql"],
  ["mysql_", "mysql"],
  ["sqlserver_", "mssql"],
  ["mongodb_", "mongodb"],
  ["oracledb_", "oracle"],
  // ClickHouse's /metrics families, lowercased on ingest: clickhousemetrics_, clickhouseprofileevents_, …
  ["clickhouse", "clickhouse"],
];

/** Labels upstream emits only when opted in; as a legend they would usually render as a literal `{label}`. */
const OPT_IN_SERIES_LABELS: ReadonlySet<string> = new Set(["oracle_db_pdb"]);

/** Engines charted from curated panels only; ClickHouse ships ~2,500 streams, far too many to seed. */
const CURATED_ONLY_SYSTEMS: ReadonlySet<string> = new Set(["clickhouse"]);

/**
 * Namespace labels per metric system. The instance label is the health
 * catalog's identity column (`identityColumnFor`), so a chart and its row's
 * health cell can never disagree about which series is the instance. Only
 * Postgres labels every series with its database; mongodb's `db_namespace`
 * is absent from the server-wide operation and network streams.
 */
const NAMESPACE_LABELS: Readonly<Record<string, string>> = {
  postgresql: "postgresql_database_name",
};

/**
 * Rate windows for engines scraped slower than the org's scrape interval: mongodbreceiver
 * polls once a minute, so `$__rate_interval` (4 x a 15s scrape) often holds one sample and
 * rate() returns nothing.
 */
const RATE_WINDOWS: Readonly<Record<string, string>> = { mongodb: "5m" };

/** Product names — one correct form worldwide, never translated. */
const ENGINE_NAMES: Readonly<Record<string, string>> = {
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  mssql: "SQL Server",
  mongodb: "MongoDB",
  oracle: "Oracle",
  clickhouse: "ClickHouse",
};

/**
 * Long-tail ordering: a substring's index here is its triage rank. Temp files,
 * locks and WAL pressure are what a slowness debugger scans for; commit
 * counters are bookkeeping. Unmatched streams sort after, alphabetically.
 */
const TRIAGE_PRIORITY: readonly string[] = ["temp", "lock", "wal", "rollback", "row"];

/**
 * What each load-chart breakdown groups by. NULL wait on a non-idle session
 * means on-CPU — an answer, not a gap — so it is named rather than blank.
 */
const LOAD_BREAKDOWN_EXPRS: Readonly<Record<DbmLoadBreakdown, (col: DbmColumnRef) => string>> = {
  waitEvent: (col) => `COALESCE(${col("o2_dbm_wait_event")}, 'CPU')`,
  // The statement text names the slice; the fingerprint backs a sample whose
  // text was dropped. Truncated so one long query cannot own the legend.
  query: (col) =>
    `COALESCE(substr(${col("o2_dbm_activity_query")}, 1, 60), ${col("o2_dbm_fingerprint")}, 'unknown')`,
  database: (col) => `COALESCE(${col("o2_dbm_database")}, 'unknown')`,
  user: (col) => `COALESCE(${col("o2_dbm_session_user")}, 'unknown')`,
};

/** How an optional column is written into SQL: its name, or a typed NULL when the stream lacks it. */
type DbmColumnRef = (name: string) => string;

/** The engine whose receiver writes this metric stream, or null for a non-DB stream. */
export function dbmMetricSystemOf(streamName: string): string | null {
  for (const [prefix, system] of PREFIX_TO_SYSTEM) {
    if (streamName.startsWith(prefix)) return system;
  }
  return null;
}

/** The metric-stream prefix an engine's receiver writes (`mssql` → `sqlserver_`), or null. */
export function dbmMetricPrefixOf(system: string | null | undefined): string | null {
  const engine = metricSystemFor(system);
  return PREFIX_TO_SYSTEM.find(([, owner]) => owner === engine)?.[0] ?? null;
}

/** `rate()` over the window the selector's engine can fill with at least two samples. */
function rated(selector: string): string {
  const window = RATE_WINDOWS[dbmMetricSystemOf(selector) ?? ""] ?? "$__rate_interval";
  return `rate(${selector}[${window}])`;
}

/** The DB-engine metric streams, optionally narrowed to one scoped engine. */
export function filterDbmMetricStreams(
  streams: MetricStream[],
  system?: string | null,
): MetricStream[] {
  const scoped = system ? metricSystemFor(system) : null;
  return (streams ?? []).filter((s) => {
    const owner = s?.name ? dbmMetricSystemOf(s.name) : null;
    if (!owner) return false;
    return scoped ? owner === scoped : true;
  });
}

/**
 * A port-tolerant identity matcher. The scope's instance is the CLIENT's
 * address (no port), while the receiver's identity label stores `host:port` —
 * exact equality never matches, the same vantage gap `normalizeInstanceHost`
 * exists to close for the health column. The regex accepts the bare host, a
 * bracketed IPv6 form, and any port. (A pooler or loopback address still
 * matches nothing — that gap is real, not a matching bug.)
 */
function instanceMatcher(label: string, value: string): string {
  const host = normalizeInstanceHost(value);
  if (!host) return `${label}="${promqlEscape(value)}"`;
  const pattern = `(\\[)?${escapeRegExp(host)}(\\])?(:[0-9]+)?`;
  return `${label}=~"${promqlEscape(pattern)}"`;
}

/**
 * The rendered matcher list scoping one stream, e.g.
 * `service_instance_id=~"db-1(:[0-9]+)?",postgresql_database_name="orders"`.
 * Empty when the scope names nothing this stream's engine can express.
 */
export function dbmPromqlSelector(streamName: string, scope: DbmMetricsScope): string {
  const system = dbmMetricSystemOf(streamName);
  const instanceLabel = system ? identityColumnFor(system) : null;
  if (!system || !instanceLabel) return "";
  const namespaceLabel = NAMESPACE_LABELS[system];
  const matchers: string[] = [];
  if (scope.instance) matchers.push(instanceMatcher(instanceLabel, scope.instance));
  if (scope.namespace && namespaceLabel) {
    matchers.push(`${namespaceLabel}="${promqlEscape(scope.namespace)}"`);
  }
  return matchers.join(",");
}

/**
 * Splices a rendered matcher list into every selector of the named operand
 * streams. The seeded queries always spell their selectors (`metric{}`), so
 * appending inside the braces is a complete rewrite, not a heuristic.
 */
export function injectPromqlSelector(
  query: string,
  operandStreams: string[],
  selector: string,
): string {
  if (!selector) return query;
  let out = query;
  for (const name of operandStreams) {
    const pattern = new RegExp(`${escapeRegExp(name)}\\{([^}]*)\\}`, "g");
    out = out.replace(
      pattern,
      (_, inner: string) => `${name}{${inner ? `${inner},${selector}` : selector}}`,
    );
  }
  return out;
}

/**
 * Whether a panel error is a stream-permission denial. This tab queries with
 * the USER's credentials (unlike the sibling tabs' module-granted endpoints),
 * so a 403 here means "no read grant on this stream" — a state to name, never
 * the engine's raw "Unauthorized Access" body text.
 */
export function panelErrorIsForbidden(event: { code?: unknown } | null | undefined): boolean {
  return String(event?.code ?? "") === "403";
}

/** Whether a panel error is the engine's "Search stream not found" (code 20002). */
export function panelErrorIsStreamMissing(
  event: { code?: unknown; message?: unknown } | null | undefined,
): boolean {
  // The loader reports the HTTP status ahead of the body's 20002, so the message is the reliable half.
  if (String(event?.code ?? "") === "20002") return true;
  return /search stream not found/i.test(String(event?.message ?? ""));
}

/** `postgresql_bgwriter_buffers_allocated` → `Bgwriter buffers allocated`. */
export function humanizeDbmMetricName(streamName: string): string {
  let rest = streamName;
  for (const [prefix] of PREFIX_TO_SYSTEM) {
    if (rest.startsWith(prefix)) {
      rest = rest.slice(prefix.length);
      break;
    }
  }
  const words = rest.replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Case-insensitive needle over title, key and help (the metric id lives there). */
export function filterDbmMetricPanels(
  entries: DbmMetricPanelEntry[],
  needle: string,
): DbmMetricPanelEntry[] {
  const q = needle.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter(
    (e) =>
      String(e.title).toLowerCase().includes(q) ||
      e.key.toLowerCase().includes(q) ||
      e.help.toLowerCase().includes(q),
  );
}

/** The DBM Metrics tab's grid: curated triage roles first, then per-engine groups. */
export function buildDbmMetricsSections(
  streams: MetricStream[],
  scope: DbmMetricsScope,
  t: TranslateFn,
  opts: { excludeStreams?: Set<string> } = {},
): DbmMetricsSections {
  // A missing `stats` block is unknown, not empty — only a measured zero hides.
  const kept = filterDbmMetricStreams(streams, scope.system).filter(
    (s) => !(s.stats && (s.stats.doc_num ?? 0) === 0),
  );

  const cards = buildMetricCards(kept).filter((card) => !card.unsupported);
  const cardByName = new Map(cards.map((card) => [card.name, card]));

  const { featured, consumed } = buildFeatured(cardByName, scope, t);

  const groups: DbmMetricsSections["groups"] = [];
  for (const [, system] of PREFIX_TO_SYSTEM) {
    const curated = buildCurated(system, cardByName, scope, t, consumed);
    const seeded = cards
      .filter(() => !CURATED_ONLY_SYSTEMS.has(system))
      .filter((card) => !consumed.has(card.name))
      .filter((card) => !opts.excludeStreams?.has(card.name))
      .filter((card) => dbmMetricSystemOf(card.name) === system)
      .sort(compareByTriage)
      .map((card) => seededEntry(card, kept, scope));
    const panels = [...curated, ...seeded];
    if (panels.length) groups.push({ system, panels });
  }

  return { featured, groups };
}

function triageRank(name: string): number {
  const idx = TRIAGE_PRIORITY.findIndex((needle) => name.includes(needle));
  return idx === -1 ? TRIAGE_PRIORITY.length : idx;
}

function compareByTriage(a: MetricCard, b: MetricCard): number {
  return triageRank(a.name) - triageRank(b.name) || a.name.localeCompare(b.name);
}

/* ----------------------------- featured roles ----------------------------- */

export interface DbmPanelQuery {
  query: string;
  stream: string;
  legend: string;
}

/**
 * The curated first row, composed from the catalog: connections WITH its limit
 * as a reference series, the cache-hit RATIO instead of two raw counters, then
 * replication lag and deadlocks. A role whose stream this org does not ship is
 * skipped, never rendered empty.
 */
function buildFeatured(
  cardByName: Map<string, MetricCard>,
  scope: DbmMetricsScope,
  t: TranslateFn,
): { featured: DbmMetricPanelEntry[]; consumed: Set<string> } {
  const featured: DbmMetricPanelEntry[] = [];
  const consumed = new Set<string>();

  for (const [, system] of PREFIX_TO_SYSTEM) {
    const spec = (role: DbmMetricRole): DbmMetricSpec | undefined =>
      DBM_INSTANCE_METRICS.find((s) => metricSystemFor(s.system) === system && s.role === role);
    const has = (s: DbmMetricSpec | undefined): s is DbmMetricSpec =>
      !!s && cardByName.has(s.stream);
    const consume = (...specs: Array<DbmMetricSpec | undefined>) =>
      specs.forEach((s) => s && consumed.add(s.stream));

    const noDataText = (streamName: string) =>
      CURATED_ENGINE_PANELS[system] ? curatedNoDataText([streamName], scope, t) : undefined;

    const conn = spec("connections");
    if (has(conn)) {
      const extra = spec("connectionsExtra");
      const queries: DbmPanelQuery[] = [
        has(extra) ? summedSpecQuery(conn, extra, scope) : specQuery(conn, scope),
      ];
      if (has(extra)) consume(extra);
      const limit = spec("connectionLimit");
      const available = spec("connectionsAvailable");
      if (has(limit)) {
        queries.push({ ...specQuery(limit, scope), legend: t("dbm.metrics.limitLegend") });
        consume(limit);
      } else if (has(available)) {
        queries.push({
          ...specQuery(available, scope),
          legend: String(t("dbm.metrics.legends.available")),
        });
        consume(available);
      }
      consume(conn);
      featured.push(
        rolePanel(system, "connections", queries, cardByName.get(conn.stream)!, t, {
          unit: cardByName.get(conn.stream)!.unit || null,
          noDataText: noDataText(conn.stream),
        }),
      );
    }

    const hit = spec("cacheHit");
    const read = spec("cacheRead");
    if (has(hit) && has(read)) {
      const query = cacheCountersOverlap(system)
        ? mysqlOverlapRatio(hit, read, scope)
        : disjointRatio(hit, read, scope);
      consume(hit, read);
      featured.push(
        rolePanel(
          system,
          "cacheHitRatio",
          [{ query, stream: hit.stream, legend: String(t("dbm.metrics.roles.cacheHitRatio")) }],
          cardByName.get(hit.stream)!,
          t,
          { unit: "percent-1", noDataText: noDataText(hit.stream) },
        ),
      );
    } else {
      // SQL Server publishes the ratio itself, already scaled to 0–100.
      const pct = spec("cacheHitPercent");
      if (has(pct)) {
        consume(pct);
        featured.push(
          rolePanel(
            system,
            "cacheHitRatio",
            [specQuery(pct, scope)],
            cardByName.get(pct.stream)!,
            t,
            { unit: "percent", noDataText: noDataText(pct.stream) },
          ),
        );
      }
    }

    for (const role of ["replicationLag", "deadlocks"] as const) {
      const s = spec(role);
      if (!has(s)) continue;
      consume(s);
      featured.push(
        rolePanel(system, role, [specQuery(s, scope)], cardByName.get(s.stream)!, t, {
          unit: s.cumulative ? null : cardByName.get(s.stream)!.unit || null,
        }),
      );
    }
  }

  return { featured, consumed };
}

/** One catalog stream as a promql query: rated iff cumulative, catalog filter as matcher. */
function specQuery(spec: DbmMetricSpec, scope: DbmMetricsScope): DbmPanelQuery {
  const inner = ratedSelector(spec, scope, spec.cumulative);
  const byLabels = [spec.identityColumn, ...(spec.seriesColumns ?? [])];
  const aggregate = spec.aggregate === "sum" ? "sum" : "max";
  const seriesLabel = spec.seriesColumns?.at(-1);
  const legendLabel =
    seriesLabel && !OPT_IN_SERIES_LABELS.has(seriesLabel) ? seriesLabel : spec.identityColumn;
  return {
    query: `${aggregate} by (${byLabels.join(", ")}) (${inner})`,
    stream: spec.stream,
    legend: `{${legendLabel}}`,
  };
}

/** Two single-reading gauges of one instance as one series, e.g. ClickHouse's TCP + HTTP connections. */
function summedSpecQuery(
  spec: DbmMetricSpec,
  extra: DbmMetricSpec,
  scope: DbmMetricsScope,
): DbmPanelQuery {
  const by = `max by (${spec.identityColumn})`;
  return {
    query:
      `${by} (${ratedSelector(spec, scope, spec.cumulative)}) + ` +
      `${by} (${ratedSelector(extra, scope, extra.cumulative)})`,
    stream: spec.stream,
    legend: `{${spec.identityColumn}}`,
  };
}

function ratedSelector(spec: DbmMetricSpec, scope: DbmMetricsScope, rate: boolean): string {
  const matchers = [
    spec.filter ? `${spec.filter.column}="${promqlEscape(spec.filter.value)}"` : "",
    dbmPromqlSelector(spec.stream, scope),
  ]
    .filter(Boolean)
    .join(",");
  const selector = `${spec.stream}{${matchers}}`;
  return rate ? rated(selector) : selector;
}

/** Postgres publishes hits and misses as DISJOINT counters: hit / (hit + read). */
function disjointRatio(hit: DbmMetricSpec, read: DbmMetricSpec, scope: DbmMetricsScope): string {
  const h = `sum(${ratedSelector(hit, scope, true)})`;
  const r = `sum(${ratedSelector(read, scope, true)})`;
  return `${h} / (${h} + ${r})`;
}

/**
 * MySQL's `read_requests` (and Oracle's logical reads) INCLUDE the misses (`reads` ⊂ `read_requests`), so
 * the ratio is 1 - reads/read_requests — the naive hits/(hits+reads) would
 * double-count the misses and understate the ratio on disk-bound instances.
 * Same reasoning as `overlappingCacheHitRatio` in instanceMetrics.ts.
 */
function mysqlOverlapRatio(
  hit: DbmMetricSpec,
  read: DbmMetricSpec,
  scope: DbmMetricsScope,
): string {
  const reads = `sum(${ratedSelector(read, scope, true)})`;
  const requests = `sum(${ratedSelector(hit, scope, true)})`;
  return `1 - ${reads} / ${requests}`;
}

function rolePanel(
  system: string,
  role: string,
  queries: DbmPanelQuery[],
  card: MetricCard,
  t: TranslateFn,
  opts: { unit: string | null; noDataText?: string },
): DbmMetricPanelEntry {
  return {
    key: `${system}:${role}`,
    title: t("dbm.metrics.roleTitle", {
      role: t(`dbm.metrics.roles.${role}`),
      engine: raw(ENGINE_NAMES[system] ?? system),
    }),
    help: helpLine(card),
    schema: buildDbmPromqlPanelSchema({
      id: `dbm-metric-${system}-${role}`,
      chartType: "line",
      unit: opts.unit,
      queries,
      noDataText: opts.noDataText,
    }),
  };
}

/* ----------------------------- curated engines ---------------------------- */

/** The fixed-series legends under `dbm.metrics.legends`. */
type DbmCuratedLegendKey =
  | "compilations"
  | "recompilations"
  | "received"
  | "sent"
  | "commits"
  | "rollbacks"
  | "parses"
  | "hardParses"
  | "logicalReads"
  | "physicalReads"
  | "queries"
  | "failedQueries"
  | "rowsRead"
  | "rowsWritten"
  | "delayedInserts"
  | "rejectedInserts";

/** One series of a curated chart. */
interface DbmCuratedQueryDef {
  /** The stream the renderer attributes the query to; it must exist for the panel to render. */
  stream: string;
  /** PromQL, given a renderer of scoped selectors (`stream{matchers}`) for any stream. */
  promql: (sel: (stream: string) => string) => string;
  /** A `{label}` legend template, or a `dbm.metrics.legends` key for a fixed series. */
  legend: string;
  legendKey?: DbmCuratedLegendKey;
}

/** A hand-built chart for an engine whose receiver needs more than the generic rule set. */
interface DbmCuratedPanelDef {
  key: string;
  unit: string;
  queries: readonly DbmCuratedQueryDef[];
  /** Further streams the query reads beyond each series' own `stream`. */
  alsoReads?: readonly string[];
}

/**
 * SQL Server, MongoDB, Oracle and ClickHouse panels, in triage order. The
 * instance-health catalog already features connections and the cache hit ratio
 * for each engine; these cover the rest of what a slowness debugger reads.
 *
 * Two upstream quirks the queries encode:
 *  • sqlserverreceiver's `*_rate` streams are typed gauges and labelled `/s`,
 *    yet on the query-based scraper they carry the RAW cumulative
 *    `sys.dm_os_performance_counters` value (verified rising monotonically on
 *    0.158.0), so they are rated like counters.
 *  • mongodbreceiver repeats each server-wide reading once per `db_namespace`
 *    and marks document/network totals non-monotonic, though they only rise;
 *    they are deduplicated per server with `max` and rated.
 */
const CURATED_ENGINE_PANELS: Readonly<Record<string, readonly DbmCuratedPanelDef[]>> = {
  mssql: [
    {
      key: "batchRequests",
      unit: "req-per-sec",
      queries: [
        {
          stream: "sqlserver_batch_request_rate",
          promql: (sel) => `sum by (host_name) (${rated(sel("sqlserver_batch_request_rate"))})`,
          legend: "{host_name}",
        },
      ],
    },
    {
      key: "compilations",
      unit: "per-sec",
      queries: [
        {
          stream: "sqlserver_batch_sql_compilation_rate",
          promql: (sel) => `sum(${rated(sel("sqlserver_batch_sql_compilation_rate"))})`,
          legend: "",
          legendKey: "compilations",
        },
        {
          stream: "sqlserver_batch_sql_recompilation_rate",
          promql: (sel) => `sum(${rated(sel("sqlserver_batch_sql_recompilation_rate"))})`,
          legend: "",
          legendKey: "recompilations",
        },
      ],
    },
    {
      key: "lockWaits",
      unit: "per-sec",
      queries: [
        {
          stream: "sqlserver_lock_wait_rate",
          promql: (sel) => `sum by (host_name) (${rated(sel("sqlserver_lock_wait_rate"))})`,
          legend: "{host_name}",
        },
      ],
    },
    {
      // Buffer Manager and each Buffer Node report it; the lowest is the pressured one.
      key: "pageLifeExpectancy",
      unit: "seconds",
      queries: [
        {
          stream: "sqlserver_page_life_expectancy",
          promql: (sel) => `min by (host_name) (${sel("sqlserver_page_life_expectancy")})`,
          legend: "{host_name}",
        },
      ],
    },
  ],
  mongodb: [
    {
      key: "operations",
      unit: "ops-per-sec",
      queries: [
        {
          stream: "mongodb_operation_count",
          promql: (sel) => `sum by (operation) (${rated(sel("mongodb_operation_count"))})`,
          legend: "{operation}",
        },
      ],
    },
    {
      key: "operationLatency",
      unit: "milliseconds",
      alsoReads: ["mongodb_operation_count"],
      queries: [
        {
          stream: "mongodb_operation_time",
          promql: (sel) =>
            `sum by (operation) (${rated(sel("mongodb_operation_time"))}) / ` +
            `sum by (operation) (${rated(sel("mongodb_operation_count"))})`,
          legend: "{operation}",
        },
      ],
    },
    {
      key: "cacheOperations",
      unit: "per-sec",
      queries: [
        {
          stream: "mongodb_cache_operations",
          promql: (sel) => `sum by (type) (${rated(sel("mongodb_cache_operations"))})`,
          legend: "{type}",
        },
      ],
    },
    {
      key: "memory",
      unit: "bytes",
      queries: [
        {
          stream: "mongodb_memory_usage",
          promql: (sel) =>
            `sum by (type) (max by (server_address, type) (${sel("mongodb_memory_usage")}))`,
          legend: "{type}",
        },
      ],
    },
    {
      key: "documentOperations",
      unit: "per-sec",
      queries: [
        {
          stream: "mongodb_document_operation_count",
          promql: (sel) =>
            `sum by (operation) (max by (server_address, operation) ` +
            `(${rated(sel("mongodb_document_operation_count"))}))`,
          legend: "{operation}",
        },
      ],
    },
    {
      key: "network",
      unit: "bytes-per-sec",
      queries: [
        {
          stream: "mongodb_network_io_receive",
          promql: (sel) => `sum(${rated(sel("mongodb_network_io_receive"))})`,
          legend: "",
          legendKey: "received",
        },
        {
          stream: "mongodb_network_io_transmit",
          promql: (sel) => `sum(${rated(sel("mongodb_network_io_transmit"))})`,
          legend: "",
          legendKey: "sent",
        },
      ],
    },
  ],
  oracle: [
    {
      key: "executions",
      unit: "ops-per-sec",
      queries: [
        {
          stream: "oracledb_executions",
          promql: (sel) => `sum by (host_name) (${rated(sel("oracledb_executions"))})`,
          legend: "{host_name}",
        },
      ],
    },
    {
      key: "transactions",
      unit: "per-sec",
      queries: [
        {
          stream: "oracledb_user_commits",
          promql: (sel) => `sum(${rated(sel("oracledb_user_commits"))})`,
          legend: "",
          legendKey: "commits",
        },
        {
          stream: "oracledb_user_rollbacks",
          promql: (sel) => `sum(${rated(sel("oracledb_user_rollbacks"))})`,
          legend: "",
          legendKey: "rollbacks",
        },
      ],
    },
    {
      // A hard parse share that climbs means statements are not sharing cursors (missing binds).
      key: "parses",
      unit: "per-sec",
      queries: [
        {
          stream: "oracledb_parse_calls",
          promql: (sel) => `sum(${rated(sel("oracledb_parse_calls"))})`,
          legend: "",
          legendKey: "parses",
        },
        {
          stream: "oracledb_hard_parses",
          promql: (sel) => `sum(${rated(sel("oracledb_hard_parses"))})`,
          legend: "",
          legendKey: "hardParses",
        },
      ],
    },
    {
      key: "reads",
      unit: "per-sec",
      queries: [
        {
          stream: "oracledb_logical_reads",
          promql: (sel) => `sum(${rated(sel("oracledb_logical_reads"))})`,
          legend: "",
          legendKey: "logicalReads",
        },
        {
          stream: "oracledb_physical_reads",
          promql: (sel) => `sum(${rated(sel("oracledb_physical_reads"))})`,
          legend: "",
          legendKey: "physicalReads",
        },
      ],
    },
    {
      key: "sessions",
      unit: "numbers",
      queries: [
        {
          stream: "oracledb_sessions_usage",
          promql: (sel) => `sum by (session_status) (${sel("oracledb_sessions_usage")})`,
          legend: "{session_status}",
        },
      ],
    },
    {
      key: "pgaMemory",
      unit: "bytes",
      queries: [
        {
          stream: "oracledb_pga_memory",
          promql: (sel) => `sum by (host_name) (${sel("oracledb_pga_memory")})`,
          legend: "{host_name}",
        },
      ],
    },
    {
      key: "tablespaceUsage",
      unit: "bytes",
      queries: [
        {
          stream: "oracledb_tablespace_size_usage",
          promql: (sel) => `max by (tablespace_name) (${sel("oracledb_tablespace_size_usage")})`,
          legend: "{tablespace_name}",
        },
      ],
    },
  ],
  clickhouse: [
    {
      key: "queries",
      unit: "per-sec",
      queries: [
        {
          stream: "clickhouseprofileevents_query",
          promql: (sel) => `sum(${rated(sel("clickhouseprofileevents_query"))})`,
          legend: "",
          legendKey: "queries",
        },
        {
          stream: "clickhouseprofileevents_failedquery",
          promql: (sel) => `sum(${rated(sel("clickhouseprofileevents_failedquery"))})`,
          legend: "",
          legendKey: "failedQueries",
        },
      ],
    },
    {
      key: "runningQueries",
      unit: "numbers",
      queries: [
        {
          stream: "clickhousemetrics_query",
          promql: (sel) => `max by (service_instance_id) (${sel("clickhousemetrics_query")})`,
          legend: "{service_instance_id}",
        },
      ],
    },
    {
      key: "rows",
      unit: "per-sec",
      queries: [
        {
          stream: "clickhouseprofileevents_selectedrows",
          promql: (sel) => `sum(${rated(sel("clickhouseprofileevents_selectedrows"))})`,
          legend: "",
          legendKey: "rowsRead",
        },
        {
          stream: "clickhouseprofileevents_insertedrows",
          promql: (sel) => `sum(${rated(sel("clickhouseprofileevents_insertedrows"))})`,
          legend: "",
          legendKey: "rowsWritten",
        },
      ],
    },
    {
      key: "memory",
      unit: "bytes",
      queries: [
        {
          stream: "clickhousemetrics_memorytracking",
          promql: (sel) =>
            `max by (service_instance_id) (${sel("clickhousemetrics_memorytracking")})`,
          legend: "{service_instance_id}",
        },
      ],
    },
    {
      // Inserts are throttled, then refused ("Too many parts"), as this climbs toward parts_to_throw_insert.
      key: "maxParts",
      unit: "numbers",
      queries: [
        {
          stream: "clickhouseasyncmetrics_maxpartcountforpartition",
          promql: (sel) =>
            `max by (service_instance_id) (${sel("clickhouseasyncmetrics_maxpartcountforpartition")})`,
          legend: "{service_instance_id}",
        },
      ],
    },
    {
      key: "insertThrottling",
      unit: "per-sec",
      queries: [
        {
          stream: "clickhouseprofileevents_delayedinserts",
          promql: (sel) => `sum(${rated(sel("clickhouseprofileevents_delayedinserts"))})`,
          legend: "",
          legendKey: "delayedInserts",
        },
        {
          stream: "clickhouseprofileevents_rejectedinserts",
          promql: (sel) => `sum(${rated(sel("clickhouseprofileevents_rejectedinserts"))})`,
          legend: "",
          legendKey: "rejectedInserts",
        },
      ],
    },
    {
      key: "merges",
      unit: "numbers",
      queries: [
        {
          stream: "clickhousemetrics_merge",
          promql: (sel) => `max by (service_instance_id) (${sel("clickhousemetrics_merge")})`,
          legend: "{service_instance_id}",
        },
      ],
    },
    {
      key: "replicaDelay",
      unit: "seconds",
      queries: [
        {
          stream: "clickhouseasyncmetrics_replicasmaxabsolutedelay",
          promql: (sel) =>
            `max by (service_instance_id) (${sel("clickhouseasyncmetrics_replicasmaxabsolutedelay")})`,
          legend: "{service_instance_id}",
        },
      ],
    },
  ],
};

/** Every stream a curated panel reads; the remainder grid never charts these again. */
function curatedStreamsOf(def: DbmCuratedPanelDef): string[] {
  return [...def.queries.map((q) => q.stream), ...(def.alsoReads ?? [])];
}

/** Names the missing stream and scope, so an empty chart reads as absent data, not a broken page. */
function curatedNoDataText(streams: string[], scope: DbmMetricsScope, t: TranslateFn): string {
  const stream = raw(streams.join(", "));
  return String(
    scope.instance
      ? t("dbm.metrics.noSeries.instance", { stream, instance: raw(scope.instance) })
      : t("dbm.metrics.noSeries.any", { stream }),
  );
}

/**
 * The curated charts of one engine whose streams this org ships. A panel
 * missing any stream it reads is skipped, never rendered empty; the streams it
 * reads join `consumed` so the seeded remainder does not repeat them.
 */
function buildCurated(
  system: string,
  cardByName: Map<string, MetricCard>,
  scope: DbmMetricsScope,
  t: TranslateFn,
  consumed: Set<string>,
): DbmMetricPanelEntry[] {
  const entries: DbmMetricPanelEntry[] = [];
  for (const def of CURATED_ENGINE_PANELS[system] ?? []) {
    const streams = curatedStreamsOf(def);
    if (!streams.every((name) => cardByName.has(name))) continue;
    streams.forEach((name) => consumed.add(name));
    const sel = (name: string) => `${name}{${dbmPromqlSelector(name, scope)}}`;
    entries.push({
      key: `${system}:${def.key}`,
      title: t(`dbm.metrics.enginePanels.${def.key}`),
      help: streams.join(", "),
      schema: buildDbmPromqlPanelSchema({
        id: `dbm-metric-${system}-${def.key}`,
        chartType: "line",
        unit: def.unit,
        queries: def.queries.map((q) => ({
          query: q.promql(sel),
          stream: q.stream,
          legend: q.legendKey ? String(t(`dbm.metrics.legends.${q.legendKey}`)) : q.legend,
        })),
        noDataText: curatedNoDataText(streams, scope, t),
      }),
    });
  }
  return entries;
}

/* ------------------------------ grid panels ------------------------------- */

/** A grid panel, seeded by the metrics explorer's generic rule set. */
function seededEntry(
  card: MetricCard,
  streams: MetricStream[],
  scope: DbmMetricsScope,
): DbmMetricPanelEntry {
  const seed = buildPromqlSeed(card.name, streams, { allowChartTypeChange: true });
  const selector = dbmPromqlSelector(card.name, scope);
  const window = RATE_WINDOWS[dbmMetricSystemOf(card.name) ?? ""];
  const seeded = window ? seed.query.replaceAll("[$__rate_interval]", `[${window}]`) : seed.query;
  const query = injectPromqlSelector(seeded, operandStreamsOf(card), selector);
  const shortName = humanizeDbmMetricName(card.name);

  return {
    key: card.name,
    title: raw(shortName),
    help: helpLine(card),
    schema: buildDbmPromqlPanelSchema({
      id: `dbm-metric-${card.name}`,
      chartType: seed.chartType ?? "line",
      unit: seed.config.unit ?? null,
      unitCustom: seed.config.unit_custom ?? null,
      // A labelless series otherwise renders its legend as a literal `{}`.
      queries: [{ query, stream: seed.stream, legend: seed.legend || shortName }],
      heatmap: seed.config.heatmap_mode
        ? {
            heatmap_mode: seed.config.heatmap_mode,
            bucket_unit: seed.config.bucket_unit,
            bucket_unit_custom: seed.config.bucket_unit_custom,
          }
        : undefined,
    }),
  };
}

/** The metric id first — it is how the reader finds the stream — then the exporter's prose. */
function helpLine(card: MetricCard): string {
  return card.help ? `${card.name} — ${card.help}` : card.name;
}

/* ----------------------------- schema assembly ---------------------------- */

export interface DbmPanelSchemaArgs {
  id: string;
  chartType: string;
  unit: string | null;
  unitCustom?: string | null;
  queries: DbmPanelQuery[];
  heatmap?: Record<string, any>;
  /** What the empty chart says instead of the engine's generic "No data". */
  noDataText?: string;
}

export function buildDbmPromqlPanelSchema(args: DbmPanelSchemaArgs): Record<string, any> {
  return {
    version: 2,
    id: args.id,
    title: "",
    description: "",
    type: args.chartType,
    config: {
      ...basePanelConfig(),
      unit: args.unit,
      decimals: decimalsFor(args.unit),
      unit_custom: args.unitCustom ?? null,
      ...(args.heatmap ?? {}),
      ...(args.noDataText ? { no_data_text: args.noDataText } : {}),
    },
    queryType: "promql",
    queries: args.queries.map((q) => ({
      query: q.query,
      customQuery: true,
      vrlFunctionQuery: "",
      fields: {
        stream: q.stream,
        stream_type: "metrics",
        x: [],
        y: [],
        z: [],
        breakdown: [],
        filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
        latitude: null,
        longitude: null,
        weight: null,
      },
      config: {
        promql_legend: q.legend,
        layer_type: "scatter",
        weight_fixed: 1,
        limit: 0,
        min: 0,
        max: 100,
        time_shift: [],
      },
    })),
  };
}

/* ------------------------------- load chart ------------------------------- */

/** Axis labels the load panel renders; the page passes translated text. */
export interface DbmLoadPanelLabels {
  time?: I18nText;
  sessions?: I18nText;
  segment?: I18nText;
  /** Replaces the engine's generic "No data" on an empty chart. */
  noDataText?: string;
}

/** Single-quote doubling for values spliced into panel SQL. */
export const dbmSqlEscape = (value: string) => value.replace(/'/g, "''");

/** Whether a known column set lacks `name`. A column exists only once a record has carried it. */
export const dbmColumnAbsent = (columns: DbmStreamColumns, name: string): boolean =>
  !!columns && columns.size > 0 && !columns.has(name);

/**
 * The database load chart: AVERAGE ACTIVE SESSIONS per time bucket,
 * stacked by the chosen dimension, from the server-vantage activity samples.
 *
 * Three claims the SQL must keep true:
 *  • Zoom-invariant: per-poll session counts are summed over the bucket and
 *    divided by the bucket's poll count, so the y-axis means the same thing at
 *    every window width. A raw distinct-count inflates with bucket width.
 *  • Engine-neutral: idle sessions are EXCLUDED rather than active ones
 *    allow-listed — MySQL has no `active` state (`running`/`waiting`/`other`),
 *    and an allow-list silently zeroed its CPU band.
 *  • Fleet-safe: sessions count once per poll ROW, never DISTINCT pid across
 *    instances — a pid is unique per instance, not globally.
 */
export function buildDbmLoadPanelSchema(
  scope: DbmMetricsScope,
  labels: DbmLoadPanelLabels = {},
  breakdown: DbmLoadBreakdown = "waitEvent",
  columns: DbmStreamColumns = null,
): Record<string, any> {
  // Search refuses SQL that names a column the stream lacks, so each optional one is written through `col`.
  const col: DbmColumnRef = (name) => (dbmColumnAbsent(columns, name) ? ABSENT_COLUMN_SQL : name);
  const state = col("o2_dbm_session_state");
  const predicates = [
    "o2_dbm_kind = 'activity'",
    // Prefix match: 'idle in transaction' (+ its aborted variant) also waits
    // on ClientRead and painted a constant band of fake load. MySQL's states
    // never start with 'idle', so its sessions are untouched.
    `(${state} IS NULL OR ${state} NOT LIKE 'idle%')`,
  ];
  if (scope.system) predicates.push(`${col("o2_dbm_engine")} = '${dbmSqlEscape(scope.system)}'`);
  if (scope.instance)
    predicates.push(`${col("o2_dbm_instance")} = '${dbmSqlEscape(scope.instance)}'`);
  if (scope.namespace)
    predicates.push(`${col("o2_dbm_database")} = '${dbmSqlEscape(scope.namespace)}'`);
  const where = predicates.join(" AND ");

  // GROUP BY repeats every expression, `ts` and `poll` included: a stream column of
  // the same name (the log recipes write `ts`) outranks a SELECT alias there.
  // Per-bucket poll counts come from DENSE_RANK + MAX windows over ONE scan —
  // a COUNT(DISTINCT) self-join reads the stream twice for the same numbers
  // (verified identical), and window COUNT(DISTINCT) is unsupported. The
  // trailing LIMIT lifts the search API's 1000-row result cap.
  const dim = LOAD_BREAKDOWN_EXPRS[breakdown](col);
  const sql =
    `SELECT ts, segment, SUM(cnt) * 1.0 / MAX(polls) AS sessions FROM ` +
    `(SELECT ts, segment, cnt, MAX(rnk) OVER (PARTITION BY ts) AS polls FROM ` +
    `(SELECT ts, segment, poll, cnt, DENSE_RANK() OVER (PARTITION BY ts ORDER BY poll) AS rnk FROM ` +
    `(SELECT histogram(_timestamp) AS ts, ${dim} AS segment, o2_dbm_timestamp AS poll, COUNT(*) AS cnt ` +
    `FROM "${DBM_SERVER_STREAM}" WHERE ${where} GROUP BY histogram(_timestamp), ${dim}, o2_dbm_timestamp) AS b) AS w) AS x ` +
    `GROUP BY ts, segment ORDER BY ts ASC LIMIT 30000`;

  const schema = buildDbmSqlPanelSchema({
    id: "dbm-metric-load",
    chartType: "line",
    unit: "numbers",
    stream: DBM_SERVER_STREAM,
    sql,
    xLabel: labels.time ?? raw("ts"),
    yAlias: "sessions",
    yLabel: labels.sessions ?? raw("sessions"),
    segmentLabel: labels.segment ?? raw("segment"),
    noDataText: labels.noDataText,
  });
  // Average active sessions is fractional (0.5 = one session busy half the time), unlike the other counts.
  schema.config.decimals = 1;
  return schema;
}

/** The load chart's named empty state, for the engines whose charts name what is missing. */
export function dbmLoadNoDataText(scope: DbmMetricsScope, t: TranslateFn): string | undefined {
  const system = metricSystemFor(scope.system);
  return CURATED_ENGINE_PANELS[system]
    ? curatedNoDataText([DBM_SERVER_STREAM], scope, t)
    : undefined;
}

/** Inputs for a self-querying SQL timeseries panel: `ts` / y-alias / `segment` columns. */
export interface DbmSqlPanelArgs {
  id: string;
  chartType: string;
  unit: string | null;
  stream: string;
  sql: string;
  xLabel: I18nText;
  yAlias: string;
  yLabel: I18nText;
  segmentLabel: I18nText;
  noDataText?: string;
}

export function buildDbmSqlPanelSchema(args: DbmSqlPanelArgs): Record<string, any> {
  const axis = (aliasName: string, label: I18nText) => ({
    alias: aliasName,
    column: aliasName,
    color: null,
    label,
  });

  return {
    version: 2,
    id: args.id,
    title: "",
    description: "",
    type: args.chartType,
    config: {
      ...basePanelConfig(),
      unit: args.unit,
      decimals: decimalsFor(args.unit),
      unit_custom: "",
      // Top 5 series keep the legend readable; the rest fold into "Other" only where a sum means something (counts, not averages).
      top_results: 5,
      top_results_others: args.unit === "numbers",
      // A gap in sparse SQL data breaks the line: a bridge drawn across it reads as values that were never sampled.
      connect_nulls: false,
      show_symbol: true,
      ...(args.noDataText ? { no_data_text: args.noDataText } : {}),
    },
    queryType: "sql",
    queries: [
      {
        query: args.sql,
        customQuery: true,
        vrlFunctionQuery: "",
        fields: {
          stream: args.stream,
          stream_type: "logs",
          x: [axis("ts", args.xLabel)],
          y: [axis(args.yAlias, args.yLabel)],
          z: [],
          breakdown: [axis("segment", args.segmentLabel)],
          filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
          latitude: null,
          longitude: null,
          weight: null,
        },
        config: {
          promql_legend: "",
          layer_type: "scatter",
          weight_fixed: 1,
          limit: 0,
          min: 0,
          max: 100,
          time_shift: [],
        },
      },
    ],
  };
}

/** Counts read as whole numbers; everything else (durations, rates, sizes) needs one decimal at most. */
const decimalsFor = (unit: string | null | undefined): number => (unit === "numbers" ? 0 : 1);

function basePanelConfig(): Record<string, any> {
  return {
    show_legends: true,
    legends_position: "bottom",
    decimals: 2,
    connect_nulls: false,
    // The card title already names the metric, and every x-axis is time: axis titles only took room.
    axis_label_mode: "hide",
    no_value_replacement: "",
    show_symbol: false,
    line_interpolation: "smooth",
    axis_border_show: true,
    wrap_table_cells: false,
    base_map: { type: "osm" },
    map_view: { zoom: 1, lat: 0, lng: 0 },
    mark_line: [],
  };
}
