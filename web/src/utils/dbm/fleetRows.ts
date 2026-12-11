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
 * The fleet union — what turns a client-vantage list into an answer to "which
 * of my forty instances is unhealthy".
 *
 * The Databases page enumerates databases that APPLICATIONS talked to, so an
 * instance nobody queried in the window — an idle replica, a batch-only
 * database, a host provisioned an hour ago — does not appear at all. That is
 * not a gap in the data; it is what a client vantage IS, and it makes the
 * fleet question unanswerable by construction. Every instance the collector can
 * reach is therefore unioned in, carrying its health with its query columns
 * empty.
 *
 * Two rules the union must not break:
 *
 *  • A trafficless row states NO query figures. A zero would be a measurement
 *    the client vantage never made, and it would sort to the top of "fastest
 *    database" while claiming an idle replica served traffic instantly.
 *
 *  • `trafficless` records which vantage produced the row, never whether a
 *    figure happens to be present. Deriving it from a missing call count would
 *    label a real database nobody could measure as one nobody uses.
 *
 * Two reads can discover a trafficless instance: the metric streams, and the
 * server-vantage `_o2_dbm_server` rows the page already holds (activity samples,
 * blocking samples — each names the instance it was sampled on). The second
 * source is what saves the user who did all the collector setup but has no
 * APM: their instances are known ONLY to the server vantage, and without this
 * union the overview is empty while working data sits one tab away.
 *
 * A server-known instance carries only what its vantage measured — its
 * identity. Its metrics cell goes through the same resolver a client row's
 * does, so it states why the metrics read has nothing (`no-data`, `unmatched`)
 * rather than fabricating a figure.
 */

import type { DbTotalsRow } from "@/services/db_monitoring";

import {
  findMetricKey,
  instanceIdentityKey,
  normalizeInstanceHost,
  metricsForSet,
  resolveRowMetrics,
  splitIdentityKey,
  type DbmInstanceMetricSet,
  type DbmMergeContext,
  type DbmRowMetrics,
} from "./instanceMetrics";

export interface DbmFleetInstance {
  key: string;
  db_system: string;
  db_instance: string;
  metrics: DbmInstanceMetricSet;
}

/**
 * An instance as a `_o2_dbm_server` row names it — identity and nothing else.
 * That is all the shape carries on purpose: the server vantage measured no
 * query figure and no metric series for the union to state, so no field
 * exists for one to be fabricated into.
 */
export interface DbmServerInstanceRef {
  db_system?: string | null;
  db_instance?: string | null;
}

/**
 * The distinct instances a set of `_o2_dbm_server` rows names, deduplicated onto
 * the union's own identity grain.
 *
 * An ENGINE-ONLY ref — a row carrying `db_system` but no `db_instance`, which
 * is what the statement-log feed produces today — collapses into any NAMED
 * ref of the same engine: those statements almost certainly ran on one of the
 * named instances, and a second "engine, unnamed" row beside them would count
 * a database nobody can point at. An engine with NO named ref keeps one
 * engine-only entry, because it is the only evidence that engine exists at
 * all. A row naming no engine identifies nothing the fleet can render, and is
 * dropped.
 *
 * This list is built ONCE, in the shared badge fold (`useDbmTabCounts`), and
 * consumed by both the tab badge and the Overview's fleet union — the tile and
 * the badge count the same identities by construction, not by coincidence.
 */
export const dedupeServerInstanceRefs = (
  rows: readonly DbmServerInstanceRef[],
): DbmServerInstanceRef[] => {
  const named = new Map<string, DbmServerInstanceRef>();
  const engineOnly = new Map<string, DbmServerInstanceRef>();
  for (const row of rows) {
    const engine = (row.db_system ?? "").trim().toLowerCase();
    if (!engine) continue;
    const key = instanceIdentityKey(row.db_system, row.db_instance);
    if (key) {
      if (!named.has(key)) {
        named.set(key, { db_system: row.db_system, db_instance: row.db_instance });
      }
    } else if (!engineOnly.has(engine)) {
      engineOnly.set(engine, { db_system: row.db_system, db_instance: null });
    }
  }
  const namedEngines = new Set([...named.keys()].map((key) => splitIdentityKey(key)?.system ?? ""));
  return [
    ...named.values(),
    ...[...engineOnly.entries()]
      .filter(([engine]) => !namedEngines.has(engine))
      .map(([, ref]) => ref),
  ];
};

/** One non-client instance: the engine and name its row shows, and its readings if any. */
interface DiscoveredInstance {
  system: string;
  instance: string;
  set: DbmInstanceMetricSet | null;
}

export type DbmFleetRow = Partial<DbTotalsRow> & {
  db_system: string;
  db_instance: string;
  rowKey: string;
  /** The receiver reports it, but no application queried it in this window. */
  trafficless: boolean;
  metrics?: DbmRowMetrics;
};

/**
 * A client row's identity: its own grain, which includes the namespace.
 * NUL separates the parts, matching `totalsKey`: it is the one byte that
 * cannot appear in a host or database name, so no two distinct rows can spell
 * the same key.
 */
const clientRowKey = (row: DbTotalsRow): string =>
  `db\u0000${row.db_system}\u0000${row.db_instance}\u0000${row.db_namespace ?? ""}`;

/**
 * A trafficless row's identity. Prefixed differently from a client row so the
 * two namespaces can never collide, however an instance happens to be named.
 */
const fleetRowKey = (key: string): string => `fleet\u0000${key}`;

/** Every instance the metrics read found, back in row terms. */
export const fleetInstances = (
  metricsByKey: Map<string, DbmInstanceMetricSet>,
): DbmFleetInstance[] => {
  const instances: DbmFleetInstance[] = [];
  for (const [key, metrics] of metricsByKey) {
    const parts = splitIdentityKey(key);
    if (!parts) continue;
    instances.push({ key, db_system: parts.system, db_instance: parts.host, metrics });
  }
  return instances;
};

/**
 * Client-vantage rows first, then every receiver instance none of them
 * matched.
 *
 * The client rows keep their order and their figures: a user arriving at the
 * page sees exactly what they saw before, with the fleet appended rather than
 * interleaved. Under a pooler the same instance legitimately appears twice —
 * the address the client dialled, whose metrics are unmatched, and the real
 * host the receiver scrapes, which has no traffic — because collapsing them
 * would assert a link we cannot prove.
 */
export const unionFleetRows = (
  rows: DbTotalsRow[],
  metricsByKey: Map<string, DbmInstanceMetricSet>,
  context: DbmMergeContext & {
    system?: string | null;
    /** The Schema filter; only query traffic can show a server holds that schema. */
    namespace?: string | null;
    /** Instances `_o2_dbm_server` rows name — the second discovery source. */
    serverInstances?: readonly DbmServerInstanceRef[];
  } = {},
): DbmFleetRow[] => {
  // The engine filter reaches the client rows as a request param, so it has to
  // be applied to the discovered instances here or the page shows MySQL rows
  // under a chip that says Postgres.
  const engine = context.system?.trim().toLowerCase() || null;
  const metricKeys = [...metricsByKey.keys()];
  const claimed = new Set<string>();
  const clientRows: DbmFleetRow[] = rows.map((row) => {
    const key = instanceIdentityKey(row.db_system, row.db_instance);
    if (key) claimed.add(key);
    // The receiver key this row's readings live under — aliased, so a MariaDB
    // client row claims its mysql endpoint and no trafficless twin appears.
    const metricKey = findMetricKey(row.db_system, row.db_instance, metricKeys);
    if (metricKey && metricKey !== "ambiguous") claimed.add(metricKey);
    return {
      ...row,
      // Namespace included, so per-schema input rows on one instance never share an id.
      rowKey: clientRowKey(row),
      trafficless: false,
      metrics: resolveRowMetrics(row.db_system, row.db_instance, metricsByKey, context),
    };
  });

  if (context.namespace) return clientRows;

  // Both non-client vantages, folded onto one identity key so an instance
  // they both report appears exactly once — with the metric set when the
  // metrics read has one, and `null` when only a `_o2_dbm_server` row names it.
  // Receiver instances are keyed by endpoint, port included: two servers on one host are two rows.
  const discovered = new Map<string, DiscoveredInstance>();
  const hostsByEngine = new Map<string, number>();
  for (const instance of fleetInstances(metricsByKey)) {
    const hostKey = instanceIdentityKey(instance.db_system, instance.db_instance) ?? instance.key;
    hostsByEngine.set(hostKey, (hostsByEngine.get(hostKey) ?? 0) + 1);
  }
  for (const instance of fleetInstances(metricsByKey)) {
    const hostKey = instanceIdentityKey(instance.db_system, instance.db_instance) ?? instance.key;
    const shared = (hostsByEngine.get(hostKey) ?? 0) > 1;
    discovered.set(instance.key, {
      system: instance.db_system,
      // The bare host reads as before; the port is kept only where it tells two servers apart.
      instance: shared ? instance.db_instance : (normalizeInstanceHost(instance.db_instance) ?? ""),
      set: instance.metrics,
    });
  }
  // Engines the server vantage names WITHOUT an instance — the statement-log
  // feed's rows carry no `db_instance`. They degrade to one engine-only row
  // below rather than being dropped, so a server-vantage-only org still counts
  // the database its statements prove exists.
  const engineOnlyRefs = new Set<string>();
  for (const server of context.serverInstances ?? []) {
    const key = instanceIdentityKey(server.db_system, server.db_instance);
    if (key) {
      const metricKey = findMetricKey(server.db_system, server.db_instance, metricKeys);
      // A port-less name over several endpoints on one host: those rows already stand for it.
      if (metricKey === "ambiguous") continue;
      const entry = metricKey ? discovered.get(metricKey) : undefined;
      if (entry) {
        // The receiver cannot tell MariaDB from MySQL, so the server vantage's engine names the row.
        entry.system = (server.db_system ?? "").trim().toLowerCase();
        continue;
      }
      if (!discovered.has(key)) {
        const parts = splitIdentityKey(key);
        if (parts) discovered.set(key, { system: parts.system, instance: parts.host, set: null });
      }
      continue;
    }
    const engineName = (server.db_system ?? "").trim().toLowerCase();
    if (engineName) engineOnlyRefs.add(engineName);
  }

  const trafficless: DbmFleetRow[] = [];
  for (const key of [...discovered.keys()].sort((a, b) => a.localeCompare(b))) {
    if (claimed.has(key)) continue;
    const found = discovered.get(key)!;
    if (engine && found.system !== engine) continue;
    trafficless.push({
      db_system: found.system,
      db_instance: found.instance,
      rowKey: fleetRowKey(key),
      trafficless: true,
      // A server-known instance states no metric figure the metrics read never
      // made: it goes through the same resolver a client row does, so its cell
      // says WHY there is nothing — no-data or unmatched — instead of carrying
      // a number from a vantage that never measured one.
      metrics: found.set
        ? metricsForSet(found.system, found.set)
        : resolveRowMetrics(found.system, found.instance, metricsByKey, context),
    });
  }

  // The engine-only degradation. Emitted only when nothing names an instance of
  // this engine — a client row or a discovered instance is strictly better
  // evidence, and the unnamed statements very likely ran on it. The row states
  // engine identity and nothing else: no instance, no figures.
  const knownEngines = new Set([
    ...rows.map((row) => (row.db_system ?? "").trim().toLowerCase()),
    ...[...discovered.values()].map((found) => found.system),
  ]);
  for (const engineName of [...engineOnlyRefs].sort((a, b) => a.localeCompare(b))) {
    if (knownEngines.has(engineName)) continue;
    if (engine && engineName !== engine) continue;
    trafficless.push({
      db_system: engineName,
      // Empty by construction: the feed named the engine and nothing more. The
      // cell renders the absence; inventing a host here would fabricate an
      // address nobody reported.
      db_instance: "",
      // A bare engine name cannot collide with an identity key — those always
      // carry a `|host` half.
      rowKey: fleetRowKey(engineName),
      trafficless: true,
      metrics: resolveRowMetrics(engineName, "", metricsByKey, context),
    });
  }

  return [...clientRows, ...trafficless];
};
