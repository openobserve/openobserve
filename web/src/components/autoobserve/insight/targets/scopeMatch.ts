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

import { hashKey } from "@tanstack/vue-query";
import { reactive, toRaw } from "vue";
import { cacheGet, cacheSet } from "@/composables/query/idbStorage";
import { IDB_PREFIX } from "@/composables/query/persisters";
import { onQueryPurge } from "@/composables/query/queryClient";
import { autoobserveKeys } from "@/services/autoobserve.querykeys";
import { scopeWhereOf, type ServiceScope } from "../bulk/bulkTargets";
import { BASELINE_LOOKBACK_US, readPartialHits } from "./baseline";

/** Whether a stream's last 7 days hold rows of the service: some, none while others arrived, or no rows at all. */
export type ScopeMatch = "match" | "none" | "quiet";

// `firstAt` is the stream stats' first row (microseconds), read with the schema.
type Fields = { names: string[]; types: Record<string, string>; firstAt?: number } | null;

type Kept<T> = { value: T; at: number };

// `rate` is rows an hour the scope's filter kept, set only by a full batched count.
type Known = Kept<ScopeMatch> & { rate?: number };

/** What a page load leaves for the next: each answer with the time it was read. */
interface SavedMatches {
  known: [string, Known][];
  rows: [string, Kept<boolean>][];
}

// A week of rows barely changes in minutes, so one answer serves every card and review for a while.
const KEEP_MS = 15 * 60_000;
const PROBES_AT_ONCE = 4;
const SAVE_DELAY_MS = 1_000;
// One query answers this many services of a stream; more columns only make the statement longer.
const SCOPES_PER_QUERY = 50;
const HOUR_US = 3_600_000_000;

const known = reactive(new Map<string, Known>());
const running = new Map<string, Promise<ScopeMatch | null>>();
// Whether a stream had any row, and its fields, are the same for every service on it.
const streamRows = new Map<string, Kept<boolean>>();
const streamFields = new Map<string, Kept<NonNullable<Fields>>>();
const restored = new Map<string, Promise<void>>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();

// One page-level pool: every probe of every run waits for one of these slots.
let freeSlots = PROBES_AT_ONCE;
const waiting: (() => void)[] = [];
let currentRun: AbortController | null = null;
// Bumped by an org switch or sign-out purge; work started under an older value keeps and writes nothing.
let generation = 0;

const quoteStream = (name: string): string => `"${name.replace(/"/g, '""')}"`;

const fresh = <T>(kept: { value: T; at: number } | undefined): T | undefined =>
  kept && Date.now() - kept.at < KEEP_MS ? kept.value : undefined;

const streamKeyOf = (org: string, s: ServiceScope): string =>
  [org, s.stream.type, s.stream.name].join("\n");

// Named the way the query persister names its entries, so an org switch and sign-out purge it.
const storageKeyOf = (org: string): string =>
  `${IDB_PREFIX}-${hashKey(autoobserveKeys.scopeMatches(org))}`;

const freshOf = <T>(map: Map<string, Kept<T>>, org: string): [string, Kept<T>][] =>
  [...toRaw(map)].filter(([key, kept]) => key.startsWith(`${org}\n`) && fresh(kept) !== undefined);

/** Brings back, once per page life, the answers an earlier load of this org read in the last 15 minutes. */
const restore = (org: string): Promise<void> => {
  const pending = restored.get(org);
  if (pending) return pending;
  const started = generation;
  const read = cacheGet<SavedMatches>(storageKeyOf(org)).then((saved) => {
    if (started !== generation) return;
    for (const [key, kept] of saved?.known ?? [])
      if (fresh(kept) !== undefined && !known.has(key)) known.set(key, kept);
    for (const [key, kept] of saved?.rows ?? [])
      if (fresh(kept) !== undefined && !streamRows.has(key)) streamRows.set(key, kept);
  });
  restored.set(org, read);
  return read;
};

// One write per burst of answers, after the stored ones are back so none is overwritten.
const saveSoon = (org: string): void => {
  clearTimeout(saveTimers.get(org));
  const started = generation;
  const timer = setTimeout(() => {
    saveTimers.delete(org);
    void restore(org).then(() => {
      if (started !== generation) return;
      const saved: SavedMatches = { known: freshOf(known, org), rows: freshOf(streamRows, org) };
      return cacheSet(storageKeyOf(org), saved, KEEP_MS);
    });
  }, SAVE_DELAY_MS);
  saveTimers.set(org, timer);
};

const keep = (
  org: string,
  key: string,
  value: ScopeMatch,
  started: number,
  rate?: number,
): void => {
  if (started !== generation) return;
  const prior = known.get(key);
  // A single read that lands after a batch keeps the batch's rate for the same answer.
  const kept = rate ?? (fresh(prior) === value ? prior?.rate : undefined);
  known.set(
    key,
    kept === undefined ? { value, at: Date.now() } : { value, at: Date.now(), rate: kept },
  );
  saveSoon(org);
};

const inSlot = async <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T | null> => {
  if (freeSlots > 0) freeSlots -= 1;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return signal.aborted ? null : await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else freeSlots += 1;
  }
};

/** The stream and service a draft is scoped to, the same before and after its fields are read. */
export const scopeIdOf = (s: ServiceScope): string =>
  [s.stream.type, s.stream.name, s.service, s.cluster ?? "", s.namespace ?? ""]
    .concat(s.serviceFields ?? [])
    .join("\n");

/** Two probes that stop at the first row: one the draft's filter keeps, then any; null when it can't be filtered. */
export const scopeMatchSql = (s: ServiceScope): { filtered: string; any: string } | null => {
  const where = scopeWhereOf(s);
  if (!where) return null;
  const any = `SELECT 1 AS n FROM ${quoteStream(s.stream.name)}`;
  return { filtered: `${any} WHERE ${where} LIMIT 1`, any: `${any} LIMIT 1` };
};

/** One query for many scopes of a stream: the stream's row count and, per scope, the rows its filter keeps. */
export const scopeBatchSql = (stream: string, wheres: string[]): string => {
  const columns = wheres.map((where, i) => `SUM(CASE WHEN ${where} THEN 1 ELSE 0 END) AS m${i}`);
  return `SELECT COUNT(*) AS n, ${columns.join(", ")} FROM ${quoteStream(stream)}`;
};

/** The kept answer for a draft's scope, read synchronously by the cards that count drafts. */
export const knownMatch = (org: string, s: ServiceScope): ScopeMatch | undefined => {
  const kept = known.get(`${org}\n${scopeIdOf(s)}`);
  return kept && Date.now() - kept.at < KEEP_MS ? kept.value : undefined;
};

/** Rows an hour the scope's filter kept over the last 7 days, once a batched probe counted them. */
export const knownRate = (org: string, s: ServiceScope): number | undefined => {
  const kept = known.get(`${org}\n${scopeIdOf(s)}`);
  return fresh(kept) === undefined ? undefined : kept?.rate;
};

/** Drops every kept answer, so the next read asks again. */
export const forgetMatches = (): void => {
  known.clear();
  streamRows.clear();
  streamFields.clear();
};

/** Stops the page's running probes, queued and in flight; for unmount, leaving the page and an org switch. */
export const cancelProbes = (): void => {
  currentRun?.abort();
  currentRun = null;
};

/** Forgets everything an earlier org or session read, and stops its probes, restores and pending writes. */
export const resetScopeMatches = (): void => {
  generation += 1;
  cancelProbes();
  for (const timer of saveTimers.values()) clearTimeout(timer);
  saveTimers.clear();
  restored.clear();
  running.clear();
  forgetMatches();
};

/** Whether the scope's filter keeps any of the stream's rows over 7 days, on fields already read; null when the read failed. */
export const checkScopeMatch = (
  org: string,
  s: ServiceScope,
  signal?: AbortSignal,
): Promise<ScopeMatch | null> => {
  const kept = knownMatch(org, s);
  if (kept) return Promise.resolve(kept);
  const sql = scopeMatchSql(s);
  if (!sql) return Promise.resolve(null);
  const key = `${org}\n${scopeIdOf(s)}`;
  const pending = running.get(key);
  if (pending && !signal) return pending;
  const end = Date.now() * 1000;
  const started = generation;
  // A partial answer with no row may have left the rows out, so it says neither yes nor no.
  const exists = (q: string): Promise<boolean | null> =>
    readPartialHits(org, s.stream.type, q, end, signal).then((read) =>
      !read ? null : read.hits.length > 0 ? true : read.partial ? null : false,
    );
  const read = Promise.resolve()
    .then(async (): Promise<ScopeMatch | null> => {
      const matched = await exists(sql.filtered);
      if (matched === null) return null;
      if (matched) return "match";
      const streamKey = streamKeyOf(org, s);
      const any = fresh(streamRows.get(streamKey)) ?? (await exists(sql.any));
      if (any === null) return null;
      if (started === generation) streamRows.set(streamKey, { value: any, at: Date.now() });
      return any ? "none" : "quiet";
    })
    .then((value) => {
      if (value) keep(org, key, value, started);
      return value;
    })
    .catch(() => null);
  if (!signal) {
    running.set(key, read);
    void read.finally(() => running.delete(key));
  }
  return read;
};

const fieldsOf = async (
  org: string,
  s: ServiceScope,
  readFields: (org: string, stream: ServiceScope["stream"]) => Promise<Fields>,
  signal: AbortSignal,
): Promise<Fields> => {
  const key = streamKeyOf(org, s);
  const kept = fresh(streamFields.get(key));
  if (kept) return kept;
  const started = generation;
  const fields = await inSlot(signal, () => readFields(org, s.stream));
  if (fields && started === generation) streamFields.set(key, { value: fields, at: Date.now() });
  return fields ?? null;
};

// A failed read keeps nothing, so the next run asks again.
const checkBatch = async (
  org: string,
  batch: ServiceScope[],
  signal: AbortSignal,
  firstAt: number | undefined,
): Promise<void> => {
  const scoped = batch.flatMap((s) => {
    const where = scopeWhereOf(s);
    return where ? [{ s, where }] : [];
  });
  if (!scoped.length) return;
  const started = generation;
  const stream = scoped[0].s.stream;
  const sql = scopeBatchSql(
    stream.name,
    scoped.map((x) => x.where),
  );
  const end = Date.now() * 1000;
  const read = await readPartialHits(org, stream.type, sql, end, signal);
  if (!read || signal.aborted || started !== generation) return;
  const { hits } = read;
  // A partitioned read can answer in partial rows; the counts add up.
  const total = (column: string) => hits.reduce((sum, hit) => sum + (Number(hit[column]) || 0), 0);
  const any = total("n") > 0;
  // A stream younger than the week spreads its rows over the hours it has existed; a partial count is no rate.
  const span = firstAt ? Math.min(BASELINE_LOOKBACK_US, end - firstAt) : null;
  const hours = !read.partial && any && span !== null ? Math.max(1, span / HOUR_US) : null;
  if (any || !read.partial) {
    streamRows.set(streamKeyOf(org, scoped[0].s), { value: any, at: Date.now() });
  }
  scoped.forEach(({ s }, i) => {
    const matched = total(`m${i}`);
    // A partial answer's zero may sit in the partitions it left out, so it blocks no alert.
    if (matched === 0 && read.partial) return;
    const value: ScopeMatch = matched > 0 ? "match" : any ? "none" : "quiet";
    const rate = hours === null ? undefined : matched / hours;
    keep(org, `${org}\n${scopeIdOf(s)}`, value, started, rate);
  });
};

/** Reads each stream's fields once and asks one query per stream for up to 50 of its scopes, 4 at a time page-wide; a new run cancels the last. */
export const probeScopes = async (
  org: string,
  scopes: ServiceScope[],
  readFields: (org: string, stream: ServiceScope["stream"]) => Promise<Fields>,
): Promise<void> => {
  cancelProbes();
  const run = new AbortController();
  currentRun = run;
  await restore(org);
  if (run.signal.aborted) return;
  const due = [...new Map(scopes.map((s) => [scopeIdOf(s), s])).values()].filter(
    (s) => !knownMatch(org, s),
  );
  const byStream = new Map<string, ServiceScope[]>();
  for (const s of due) {
    const key = streamKeyOf(org, s);
    const group = byStream.get(key);
    if (group) group.push(s);
    else byStream.set(key, [s]);
  }
  await Promise.all(
    [...byStream.values()].map(async (group) => {
      const fields = group.some((s) => !s.schema)
        ? await fieldsOf(org, group[0], readFields, run.signal)
        : null;
      const ready = group.flatMap((s) => {
        const schema = s.schema ?? fields?.names;
        return schema ? [{ ...s, schema }] : [];
      });
      const batches = [];
      for (let i = 0; i < ready.length; i += SCOPES_PER_QUERY)
        batches.push(ready.slice(i, i + SCOPES_PER_QUERY));
      await Promise.all(
        batches.map((batch) =>
          run.signal.aborted
            ? null
            : inSlot(run.signal, () => checkBatch(org, batch, run.signal, fields?.firstAt)),
        ),
      );
    }),
  );
  if (currentRun === run) currentRun = null;
};

onQueryPurge(resetScopeMatches);
