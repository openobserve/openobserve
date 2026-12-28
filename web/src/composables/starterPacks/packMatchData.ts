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

import type { QueryKey } from "@tanstack/vue-query";

import config from "@/aws-exports";
import { toStreamsByType } from "@/composables/alerts/useAlertLibrary";
import { EMPTY_LIST_STALE_TIME } from "@/composables/query/cachePolicy";
import { queryClient } from "@/composables/query/queryClient";
import { readQuery } from "@/composables/query/readQuery";
import { isOwnedStream } from "@/composables/sampleData/useSampleDataPresence";
import {
  streamFieldsQuery,
  streamNameListQuery,
  streamSchemaQuery,
} from "@/services/stream.queries";
import { streamKeys } from "@/services/stream.querykeys";
import type {
  AlertLibraryEntry,
  AlertLibraryFile,
  AlertLibraryManifest,
  StreamsByType,
} from "@/types/alertLibrary";
import { isSampleStreamName } from "@/utils/sampleData/catalog";
import { loadSemanticGroups } from "@/utils/semanticGroupsCache";

import {
  alertItem,
  dashboardItems,
  locateStream,
  matchItem,
  schemaKey,
  type LocatedStream,
  type MatchFacts,
  type MatchItem,
} from "./packMatch";
import type { BindingSources } from "./packBinding";
import { roleRepairs } from "./packDetect";
import { strictRenames } from "./strictRenames";
import {
  FieldsUnknownError,
  type PackDashboard,
  type PackRepair,
  type PackSavedView,
  type StarterPack,
} from "./types";

const FILE_READS_AT_ONCE = 8;
const FORCED_READ_GAP_MS = 30_000;
// One Home check over many streams on a slow server runs about this long, so a schema read since is current.
const SCHEMA_CURRENT_MS = 2 * 60_000;
const STREAM_TYPES = ["metrics", "logs", "traces"];
// Past this many streams a list with every schema is slower for the server than the few reads a check needs.
const MAX_BULK_STREAMS = 500;

interface StreamRow {
  name?: string;
  stream_type?: string;
  stats?: { doc_time_max?: unknown; created_at?: unknown };
}

export interface MatchSources {
  loadFile: (entry: AlertLibraryEntry) => Promise<AlertLibraryFile>;
  packs: StarterPack[];
  repairs?: PackRepair[];
}

export interface PackLibrary {
  loadManifest: () => Promise<AlertLibraryManifest | null | undefined>;
  loadAlertFile: MatchSources["loadFile"];
}

export interface PackMatch {
  alerts: Map<string, boolean>;
  dashboards: Map<string, boolean>;
  views: Map<string, boolean>;
  ready: boolean;
}

type ReadStreamColumns = (type: string, name: string) => Promise<string[]>;

interface AlertItems {
  entries: AlertLibraryEntry[];
  candidates: AlertLibraryEntry[];
  items: Array<MatchItem | null>;
}

const lastForced = new Map<string, number>();
const familySizes = new WeakMap<StreamRow[], Map<string, number>>();
const dashboardDocs = new WeakMap<PackDashboard, Promise<Record<string, any>>>();

const loadDoc = (dashboard: PackDashboard) => {
  const cached = dashboardDocs.get(dashboard);
  if (cached) return cached;
  const loaded = dashboard.load().catch((error) => {
    dashboardDocs.delete(dashboard);
    throw error;
  });
  dashboardDocs.set(dashboard, loaded);
  return loaded;
};

const columnsOf = (schema: any): string[] =>
  ((schema?.schema ?? []) as Array<{ name: string }>).map((column) => column.name);

const readAt = (queryKey: QueryKey): number =>
  queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0;

const isCurrent = (queryKey: QueryKey): boolean =>
  Date.now() - readAt(queryKey) < SCHEMA_CURRENT_MS;

const readRecently = (org: string, type: string, name: string): boolean =>
  isCurrent(streamSchemaQuery(org, name, type).queryKey);

// Metrics are read by their first word, which one source shares; logs and traces as a whole type.
const familyOf = (type: string, name: string): string => {
  if (type !== "metrics") return "";
  const end = name.indexOf("_");
  return (end > 0 ? name.slice(0, end + 1) : name).toLowerCase();
};

const familyKey = (org: string, type: string, name: string): QueryKey =>
  streamFieldsQuery(org, type, familyOf(type, name)).queryKey;

// Counted as the server filters: a case-insensitive "contains".
const familySize = (rows: StreamRow[], keyword: string): number => {
  let sizes = familySizes.get(rows);
  if (!sizes) familySizes.set(rows, (sizes = new Map()));
  let size = sizes.get(keyword);
  if (size === undefined) {
    size = rows.filter(({ name }) => (name ?? "").toLowerCase().includes(keyword)).length;
    sizes.set(keyword, size);
  }
  return size;
};

/** Whether a stream's family is too large to read in one call, going by the cached name list. */
export const isLargeFamily = (org: string, type: string, name: string): boolean => {
  const rows = queryClient.getQueryData<StreamRow[]>(streamNameListQuery(org, type).queryKey);
  return !!rows && familySize(rows, familyOf(type, name)) > MAX_BULK_STREAMS;
};

const canReadInBulk = async (org: string, type: string, name: string): Promise<boolean> => {
  if (!STREAM_TYPES.includes(type)) return false;
  const list = streamNameListQuery(org, type);
  // A page that lists streams its own way leaves none cached; without a count the single reads stay.
  if (!queryClient.getQueryData(list.queryKey)) await readQuery(list).catch(() => null);
  return !!queryClient.getQueryData(list.queryKey) && !isLargeFamily(org, type, name);
};

// One failure answers every reader of its check; a short wait or `forgetFailedFields` allows another try.
const bulkJustFailed = (queryKey: QueryKey): boolean => {
  const state = queryClient.getQueryState(queryKey);
  return state?.status === "error" && Date.now() - state.errorUpdatedAt < FORCED_READ_GAP_MS;
};

/** Lets a retry the user starts send a failed bulk read again at once. */
export const forgetFailedFields = (org: string) =>
  queryClient.removeQueries({
    queryKey: streamKeys.fieldsAll(org),
    predicate: ({ state }) => state.status === "error" && state.fetchStatus === "idle",
  });

/** One stream's fields from its family's shared read; null when only the stream's own schema can answer. */
const readBulkColumns = async (
  org: string,
  type: string,
  name: string,
  current = false,
): Promise<string[] | null> => {
  if (!(await canReadInBulk(org, type, name))) return null;
  const query = streamFieldsQuery(org, type, familyOf(type, name));
  if (bulkJustFailed(query.queryKey)) throw new FieldsUnknownError();
  // A name list read since can hold streams these rows lack, and each would cost a single read.
  const outdated = readAt(streamNameListQuery(org, type).queryKey) > readAt(query.queryKey);
  const force = outdated || (current && !isCurrent(query.queryKey));
  const rows = await readQuery(query, force).catch(() => {
    throw new FieldsUnknownError();
  });
  const row = rows.get(name);
  // Blanked fields may mean no access, and a log stream with no data may be gone: the schema call says which.
  return row?.columns.length && (type !== "logs" || row.hasData) ? row.columns : null;
};

export const inBatches = async <T, R>(
  values: T[],
  read: (value: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  for (let start = 0; start < values.length; start += FILE_READS_AT_ONCE) {
    const batch = values.slice(start, start + FILE_READS_AT_ONCE);
    results.push(...(await Promise.all(batch.map(read))));
  }
  return results;
};

/** Org groups first, then pack alias lists; groups answer 403 on OSS, so there aliases are all. */
export const readBindingSources = async (
  org: string,
  packs: StarterPack[],
): Promise<BindingSources & { titles: Record<string, string> }> => {
  const licensed = config.isEnterprise === "true" || config.isCloud === "true";
  const groups = licensed ? await loadSemanticGroups(org) : [];
  return {
    groups,
    aliases: packs.flatMap((pack) => pack.aliases ?? []),
    titles: Object.fromEntries(groups.map(({ id, display }) => [id, display])),
  };
};

const readSingleColumns = async (
  org: string,
  type: string,
  name: string,
  force = false,
): Promise<string[]> => {
  const first = columnsOf(await readQuery(streamSchemaQuery(org, name, type), force));
  if (first.length || force || readRecently(org, type, name)) return first;
  return columnsOf(await readQuery(streamSchemaQuery(org, name, type), true));
};

/** `single` asks for the stream's own schema, for a poll waiting on a stream that is still arriving. */
export const readSchemaColumns = async (
  org: string,
  type: string,
  name: string,
  { force = false, single = force }: { force?: boolean; single?: boolean } = {},
): Promise<string[]> =>
  (single ? null : await readBulkColumns(org, type, name)) ??
  readSingleColumns(org, type, name, force);

/** Re-reads fields unless this page read them in the last two minutes, so one check asks for each once. */
export const readCurrentColumns = async (org: string, type: string, name: string) =>
  (await readBulkColumns(org, type, name, true)) ??
  readSingleColumns(org, type, name, !readRecently(org, type, name));

/** Never forced, so a scan over many streams does not re-read a cached empty schema. */
export const readCachedColumns = async (org: string, type: string, name: string, single = false) =>
  (single ? null : await readBulkColumns(org, type, name)) ??
  columnsOf(await readQuery(streamSchemaQuery(org, name, type)));

const readFields = async (
  wanted: LocatedStream[],
  fields: Map<string, Set<string>>,
  read: ReadStreamColumns,
  onRead?: (key: string) => void,
) => {
  await inBatches(wanted, async ({ type, name }) => {
    try {
      const columns = await read(type, name);
      fields.set(schemaKey(type, name), new Set(columns.map((c) => c.toLowerCase())));
      onRead?.(schemaKey(type, name));
    } catch {
      // Left unknown: matchItem then answers from the stream list alone.
    }
  });
};

const readFacts = async (
  org: string,
  items: MatchItem[],
  streams: StreamsByType,
  { packs, repairs = [] }: MatchSources,
  live = false,
): Promise<MatchFacts> => {
  const located = items.flatMap((item) =>
    item.streams.flatMap((name) => locateStream(name, item.streamType, { streams, repairs }) ?? []),
  );
  const wanted = [...new Map(located.map((row) => [schemaKey(row.type, row.name), row])).values()];
  const fields = new Map<string, Set<string>>();
  await readFields(wanted, fields, (type, name) =>
    readSchemaColumns(org, type, name, { single: live }),
  );
  const { groups, aliases } = await readBindingSources(org, packs);
  return {
    streams,
    fields,
    aliases: [...groups.map(({ fields: names }) => names), ...aliases],
    repairs,
    nowMs: Date.now(),
  };
};

// A cached schema can predate a column, but a poll must not bypass the cache on every tick.
const refreshMissingFields = async (
  org: string,
  items: MatchItem[],
  facts: MatchFacts,
  live: boolean,
) => {
  const stale = new Map<string, LocatedStream>();
  for (const item of items) {
    if (matchItem(item, facts)) continue;
    const located = item.streams.map((name) => locateStream(name, item.streamType, facts));
    if (located.some((row) => !row)) continue;
    for (const row of located as LocatedStream[]) {
      const key = `${org}/${schemaKey(row.type, row.name)}`;
      if (facts.nowMs - (lastForced.get(key) ?? 0) < FORCED_READ_GAP_MS) continue;
      if (readRecently(org, row.type, row.name)) continue;
      if (!live && isCurrent(familyKey(org, row.type, row.name))) continue;
      stale.set(schemaKey(row.type, row.name), row);
    }
  }
  // Stamped only on success, so a failed read is retried on the next match.
  await readFields(
    [...stale.values()],
    facts.fields,
    (type, name) =>
      live
        ? readSchemaColumns(org, type, name, { force: true })
        : readCurrentColumns(org, type, name),
    (key) => lastForced.set(`${org}/${key}`, facts.nowMs),
  );
};

/** Stats stay zero until the first flush, so a just-created stream counts from its creation. */
export const ingestTimes = (list: StreamRow[] | null | undefined): StreamsByType =>
  toStreamsByType(
    (list ?? []).map((row) => ({
      ...row,
      stats: { doc_time_max: row?.stats?.doc_time_max || row?.stats?.created_at },
    })),
  );

/** A stream the user's own data lives in, so neither sample data nor O2's own streams match a pack. */
export const isPackStream = (row: StreamRow, type: string) =>
  isOwnedStream(row, type) && !isSampleStreamName(row.name ?? "");

// Lists cached while the org was empty say nothing about data that has arrived since.
const listedAWhileAgo = (org: string): boolean =>
  STREAM_TYPES.some(
    (type) => Date.now() - readAt(streamNameListQuery(org, type).queryKey) > EMPTY_LIST_STALE_TIME,
  );

// Home's data check makes the same read under its own key, so its answer stands in for a list no page has read.
const listStreams = (
  org: string,
  type: string,
  fresh: boolean,
  maxAgeMs?: number,
): Promise<StreamRow[]> => {
  const list = streamNameListQuery(org, type);
  const probe = queryClient.getQueryState<StreamRow[]>(streamKeys.hasDataProbe(org, type));
  // An answer marked stale, or being read again, would pass for a current list.
  const settled =
    probe?.status === "success" && probe.fetchStatus === "idle" && !probe.isInvalidated;
  if (!fresh && settled && !queryClient.getQueryData(list.queryKey)) {
    queryClient.setQueryData(list.queryKey, probe.data, { updatedAt: probe.dataUpdatedAt });
  }
  return readQuery(maxAgeMs === undefined ? list : { ...list, staleTime: maxAgeMs }, fresh);
};

/** Every stream with its last ingest time, from the page's cached lists unless `fresh` or older than `maxAgeMs`. */
export const readOrgStreams = async (
  org: string,
  fresh = false,
  maxAgeMs?: number,
): Promise<StreamsByType> => {
  const lists = await Promise.all(
    STREAM_TYPES.map((type) => listStreams(org, type, fresh, maxAgeMs)),
  );
  const rows = lists.flatMap((list, index) =>
    list
      .filter((row) => isPackStream(row, STREAM_TYPES[index]))
      .map((row) => ({ ...row, stream_type: STREAM_TYPES[index] })),
  );
  if (!rows.length && !fresh && listedAWhileAgo(org)) return readOrgStreams(org, true);
  return ingestTimes(rows);
};

/** Files are read only for alerts that pass on streams alone, so a large catalog stays cheap. */
const prepareAlerts = async (
  entries: AlertLibraryEntry[],
  streams: StreamsByType,
  sources: MatchSources,
): Promise<AlertItems> => {
  const shallow: MatchFacts = {
    streams,
    fields: new Map(),
    aliases: [],
    repairs: sources.repairs ?? [],
    nowMs: Date.now(),
  };
  const candidates = entries.filter((entry) => matchItem(alertItem(entry), shallow));
  const bundled = new Map(
    sources.packs.flatMap((pack) =>
      (pack.bundledAlerts ?? []).map(({ entry, file }) => [entry.id, file] as const),
    ),
  );
  const files = await inBatches(candidates, (entry) =>
    sources.loadFile(entry).catch(() => bundled.get(entry.id) ?? null),
  );
  return { entries, candidates, items: candidates.map((entry, i) => alertItem(entry, files[i])) };
};

const present = (items: Array<MatchItem | null>) =>
  items.filter((item): item is MatchItem => item !== null);

const alertVerdicts = ({ entries, candidates, items }: AlertItems, facts: MatchFacts) => {
  const verdicts = new Map(entries.map((entry) => [entry.id, false]));
  candidates.forEach((entry, index) => verdicts.set(entry.id, matchItem(items[index], facts)));
  return verdicts;
};

export const matchAlerts = async (
  org: string,
  entries: AlertLibraryEntry[],
  streams: StreamsByType,
  sources: MatchSources,
): Promise<Map<string, boolean>> => {
  const prepared = await prepareAlerts(entries, streams, sources);
  const facts = await readFacts(org, present(prepared.items), streams, sources);
  return alertVerdicts(prepared, facts);
};

const packEntries = async (pack: StarterPack, library: PackLibrary) => {
  const manifest = await library.loadManifest().catch(() => null);
  const listed = [...(manifest?.alerts ?? []), ...(manifest?.anomaly_alerts ?? [])];
  const bundled = (pack.bundledAlerts ?? []).map(({ entry }) => entry);
  return pack.alerts.flatMap((id) => {
    return (
      listed.find((entry) => entry.id === id) ?? bundled.find((entry) => entry.id === id) ?? []
    );
  });
};

// The installer fixes these without asking, so readiness must already count them.
const strictPackRepairs = (entries: AlertLibraryEntry[], streams: StreamsByType): PackRepair[] => {
  const metrics = new Set(streams.metrics?.keys() ?? []);
  const found = entries.flatMap((entry) => strictRenames(entry.required_streams ?? [], metrics));
  return [...new Map(found.map((repair) => [repair.from, repair])).values()];
};

// Same rule as the setup popup, so both count the same items.
const viewFits = ({ search }: PackSavedView, streams: StreamsByType, repairs: PackRepair[]) => {
  const stream = search?.data?.stream;
  const type = String(stream?.streamType ?? "logs");
  const wanted: string[] = stream?.selectedStream ?? [];
  return wanted.every(
    (name) => (locateStream(name, type, { streams, repairs })?.lastIngested ?? 0) > 0,
  );
};

/** A pack is ready when any item is; items without data are left out. `live` reads each schema on its own, for a poll. */
export const matchPack = async (
  org: string,
  pack: StarterPack,
  streams: StreamsByType,
  library: PackLibrary,
  live = false,
): Promise<PackMatch> => {
  const [entries, docs] = await Promise.all([
    packEntries(pack, library),
    // A dashboard that cannot load is not ready; the alert verdicts still stand.
    Promise.all(pack.dashboards.map((dashboard) => loadDoc(dashboard).catch(() => ({})))),
  ]);
  const guessed = await roleRepairs(pack, streams, (type, name) =>
    readCachedColumns(org, type, name, live),
  );
  const sources = {
    loadFile: library.loadAlertFile,
    packs: [pack],
    repairs: [...strictPackRepairs(entries, streams), ...guessed],
  };
  const prepared = await prepareAlerts(entries, streams, sources);
  const panels = docs.map(dashboardItems);
  const items = [...present(prepared.items), ...panels.flat()];
  const facts = await readFacts(org, items, streams, sources, live);
  await refreshMissingFields(org, items, facts, live);
  const alerts = alertVerdicts(prepared, facts);
  const dashboards = new Map(
    pack.dashboards.map((dashboard, index) => [
      dashboard.id,
      panels[index].some((item) => matchItem(item, facts)),
    ]),
  );
  const views = new Map(
    pack.savedViews.map((view) => [view.id, viewFits(view, streams, sources.repairs)]),
  );
  // A saved view alone is not worth setting a pack up for.
  const ready = [...alerts.values(), ...dashboards.values()].some(Boolean);
  return { alerts, dashboards, views, ready };
};
