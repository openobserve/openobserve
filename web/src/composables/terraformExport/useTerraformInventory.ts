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

import {
  computed,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  reactive,
  ref,
  shallowRef,
  watch,
  type Ref,
} from "vue";
import { queryClient } from "@/composables/query/queryClient";
import { dependenciesOf, type ObjectRef } from "@/utils/terraformExport/dependencies";
import {
  loadResourceType,
  RESOURCE_TYPES,
  toItems,
  unavailableReason,
  type ExportItem,
  type FetchQuery,
  type LoadContext,
  type ResourceTypeDef,
  type UnavailableReason,
} from "@/utils/terraformExport/resourceTypes";

/** What the page knows about a type before it is selected: its count, and its items once read. */
export type TypeState =
  | { status: "loading"; rows: number }
  | { status: "ready"; count: number; items: ExportItem[] | null }
  | { status: "unavailable"; reason: UnavailableReason }
  | { status: "error"; message: string };

/** The full objects of a type's exported items; `skipped` counts items the user may list but not read. */
export type DetailState =
  | { status: "loading"; done: number; total: number }
  | { status: "ready"; objects: Map<string, unknown>; skipped: number }
  | { status: "error"; message: string };

const CONCURRENCY = 4;

const isAbort = (error: unknown) => (error as { name?: string } | undefined)?.name === "AbortError";
const messageOf = (error: unknown) => String((error as Error)?.message ?? error);
const aborted = () => new DOMException("Export load cancelled", "AbortError");
const keyOf = (type: string, id: string) => `${type}\u0000${id}`;

/** Runs `tasks` at most `limit` at a time, stopping early once `signal` aborts. */
async function runLimited(
  tasks: readonly (() => Promise<void>)[],
  limit: number,
  signal: AbortSignal,
): Promise<void> {
  const queue = [...tasks];
  const worker = async () => {
    while (queue.length && !signal.aborted) await queue.shift()!();
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
}

/** Counts every type, then reads full objects only for the objects picked and, optionally, what they use. */
export function useTerraformInventory(
  org: Ref<string>,
  zoConfig: () => Record<string, any> | undefined,
  types: readonly ResourceTypeDef[] = RESOURCE_TYPES,
) {
  const defs = new Map(types.map((def) => [def.type, def]));
  const states = reactive<Record<string, TypeState>>({});
  const picks = reactive(new Map<string, Set<string>>());
  const typeErrors = reactive<Record<string, string>>({});
  const listing = reactive(new Set<string>());
  const includeDependencies = ref(true);
  // Reads land in plain maps; `progress` is the one reactive signal they bump, so a
  // read costs O(1) bookkeeping instead of re-deriving everything that depends on it.
  const objects = new Map<string, Map<string, unknown>>();
  const unreadable = new Map<string, Set<string>>();
  const depsCache = new Map<string, ObjectRef[]>();
  const requiredSets = new Map<string, Set<string>>();
  const doneCounts = new Map<string, number>();
  // A completed type keeps one DetailState object, so its files are not regenerated on other reads.
  const readyStates = new Map<string, DetailState>();
  const progress = ref(0);
  const required = shallowRef<ReadonlyMap<string, ReadonlySet<string>>>(requiredSets);
  let controller: AbortController | null = null;
  const typeControllers = new Map<string, AbortController>();
  const listings = new Map<string, Promise<ExportItem[] | null>>();
  const started = new Map<string, readonly unknown[]>();
  const inFlight = new Set<string>();
  const queued = new Set<string>();
  const queue: { type: string; id: string }[] = [];
  let workers = 0;
  let force = false;

  const fetcher =
    (fresh: boolean): FetchQuery =>
    (options) => {
      const key = JSON.stringify(options.queryKey);
      started.set(key, options.queryKey);
      const run = queryClient.fetchQuery({
        ...(options as any),
        ...(fresh ? { staleTime: 0 } : {}),
      }) as Promise<any>;
      // Only fetches still running are worth cancelling, so settled ones leave the map.
      void run.finally(() => started.delete(key)).catch(() => undefined);
      return run;
    };

  const context = (signal: AbortSignal, fresh: boolean, onProgress?: (rows: number) => void) =>
    ({
      org: org.value,
      signal,
      zoConfig: zoConfig(),
      fetchQuery: fetcher(fresh),
      onProgress,
    }) satisfies LoadContext;

  const signal = () => (controller ??= new AbortController()).signal;

  const stopType = (type: string) => {
    typeControllers.get(type)?.abort();
    typeControllers.delete(type);
    listings.delete(type);
  };

  /** A signal for one type's listing: deselecting the type or cancelling the page stops it. */
  const typeSignal = (type: string): AbortSignal => {
    const own = new AbortController();
    typeControllers.set(type, own);
    const page = signal();
    if (page.aborted) own.abort();
    else page.addEventListener("abort", () => own.abort(), { once: true });
    return own.signal;
  };

  const itemsOf = (type: string): ExportItem[] | null => {
    const state = states[type];
    return state?.status === "ready" ? state.items : null;
  };

  const itemIndex = computed(() => {
    const index = new Map<string, Map<string, ExportItem>>();
    for (const def of types) {
      const items = itemsOf(def.type);
      if (items) index.set(def.type, new Map(items.map((item) => [item.id, item])));
    }
    return index;
  });

  const isDone = (type: string, id: string) =>
    Boolean(objects.get(type)?.has(id) || unreadable.get(type)?.has(id));

  /** The object's references, worked out once when it is read. */
  const depsOf = (type: string, id: string): ObjectRef[] => {
    const key = keyOf(type, id);
    let deps = depsCache.get(key);
    if (!deps) {
      const item = itemIndex.value.get(type)?.get(id);
      const obj = objects.get(type)?.get(id);
      if (!item || obj === undefined) return [];
      deps = dependenciesOf(type, obj, item);
      depsCache.set(key, deps);
    }
    return deps;
  };

  const isRequired = (type: string, id: string) => requiredSets.get(type)?.has(id) ?? false;

  /** Adds one object and, with dependencies on, everything it reaches; returns the keys that were new. */
  const addRequired = (type: string, id: string, added: { type: string; id: string }[]) => {
    const pending = [{ type, id }];
    while (pending.length) {
      const next = pending.pop()!;
      if (!itemIndex.value.get(next.type)?.has(next.id) || isRequired(next.type, next.id)) continue;
      const set = requiredSets.get(next.type) ?? new Set<string>();
      set.add(next.id);
      readyStates.delete(next.type);
      requiredSets.set(next.type, set);
      if (isDone(next.type, next.id))
        doneCounts.set(next.type, (doneCounts.get(next.type) ?? 0) + 1);
      added.push(next);
      if (includeDependencies.value) pending.push(...depsOf(next.type, next.id));
    }
  };

  const publish = () => {
    required.value = new Map(requiredSets);
    progress.value++;
  };

  /** Rebuilds the export from the picks; runs on user actions, not on every read. */
  const rebuildRequired = () => {
    requiredSets.clear();
    doneCounts.clear();
    readyStates.clear();
    const added: { type: string; id: string }[] = [];
    for (const [type, ids] of picks) for (const id of ids) addRequired(type, id, added);
    publish();
    enqueue(added);
  };

  /** Queues reads for objects not yet read, failed, queued or in flight; O(1) per object. */
  const enqueue = (list: readonly { type: string; id: string }[]) => {
    for (const { type, id } of list) {
      const key = keyOf(type, id);
      if (typeErrors[type] || isDone(type, id) || inFlight.has(key) || queued.has(key)) continue;
      queued.add(key);
      queue.push({ type, id });
    }
    while (workers < CONCURRENCY && queue.length) void drain();
  };

  /** Records a read; a refusal marks it unreadable, any other failure marks its type failed. */
  const readOne = async (type: string, id: string) => {
    const def = defs.get(type);
    const item = itemIndex.value.get(type)?.get(id);
    if (!def || !item) return;
    const key = keyOf(type, id);
    inFlight.add(key);
    const abort = signal();
    try {
      const obj = def.detail ? await def.detail(context(abort, force), item) : item.row;
      if (abort.aborted) return;
      if (!objects.has(type)) objects.set(type, new Map());
      objects.get(type)!.set(id, obj);
    } catch (error) {
      if (abort.aborted || isAbort(error)) return;
      if (!unavailableReason(error)) {
        typeErrors[type] = messageOf(error);
        return;
      }
      if (!unreadable.has(type)) unreadable.set(type, new Set());
      unreadable.get(type)!.add(id);
    } finally {
      inFlight.delete(key);
    }
    if (!isRequired(type, id)) return;
    readyStates.delete(type);
    doneCounts.set(type, (doneCounts.get(type) ?? 0) + 1);
    // Only the new object's own references can grow the export.
    const added: { type: string; id: string }[] = [];
    if (includeDependencies.value)
      for (const dep of depsOf(type, id)) addRequired(dep.type, dep.id, added);
    if (added.length) required.value = new Map(requiredSets);
    progress.value++;
    enqueue(added);
  };

  const drain = async () => {
    workers++;
    try {
      // A queued read whose object is no longer exported is dropped when its turn comes.
      while (queue.length && !signal().aborted) {
        const next = queue.shift()!;
        queued.delete(keyOf(next.type, next.id));
        if (isRequired(next.type, next.id)) await readOne(next.type, next.id);
      }
    } finally {
      workers--;
    }
  };

  watch([() => picks, includeDependencies, itemIndex], rebuildRequired, { deep: true });

  const countOne = async (def: ResourceTypeDef, abort: AbortSignal, fresh: boolean) => {
    states[def.type] = { status: "loading", rows: 0 };
    try {
      const result = await loadResourceType(
        def,
        context(abort, fresh, (rows) => {
          if (!abort.aborted) states[def.type] = { status: "loading", rows };
        }),
      );
      if (!abort.aborted) states[def.type] = result;
    } catch (error) {
      if (abort.aborted || isAbort(error)) return;
      states[def.type] = { status: "error", message: messageOf(error) };
    }
  };

  /** Lists a count-only type once; a second caller shares the listing already running. */
  const ensureItems = (def: ResourceTypeDef): Promise<ExportItem[] | null> => {
    const known = itemsOf(def.type);
    if (known) return Promise.resolve(known);
    if (states[def.type]?.status !== "ready") return Promise.resolve(null);
    const running = listings.get(def.type);
    if (running) return running;
    const abort = typeSignal(def.type);
    listing.add(def.type);
    delete typeErrors[def.type];
    const run = (async () => {
      try {
        const ctx = context(abort, force);
        const items = toItems(def, (await def.list(ctx)) ?? [], ctx.org);
        // A listing cut off by an org switch or refresh must not overwrite the newer count.
        if (abort.aborted) throw aborted();
        states[def.type] = { status: "ready", count: items.length, items };
        return items;
      } catch (error) {
        if (abort.aborted || isAbort(error)) return null;
        typeErrors[def.type] = messageOf(error);
        return null;
      } finally {
        // A newer listing of the same type owns the bookkeeping once this one was replaced.
        if (typeControllers.get(def.type)?.signal === abort) {
          listings.delete(def.type);
          listing.delete(def.type);
        }
      }
    })();
    listings.set(def.type, run);
    return run;
  };

  /** Clears read objects, so the next reads fetch them afresh. */
  const forgetObjects = (only?: readonly string[]) => {
    const all = only ?? [
      ...new Set([...objects.keys(), ...unreadable.keys(), ...Object.keys(typeErrors)]),
    ];
    for (const type of all) {
      readyStates.delete(type);
      objects.delete(type);
      unreadable.delete(type);
      delete typeErrors[type];
      for (const key of [...depsCache.keys()])
        if (key.startsWith(`${type}\u0000`)) depsCache.delete(key);
    }
  };

  /** Stops every read and cancels this page's queries still in flight that nothing else watches. */
  const cancel = () => {
    controller?.abort();
    controller = null;
    queue.length = 0;
    queued.clear();
    for (const type of [...typeControllers.keys()]) stopType(type);
    listing.clear();
    for (const key of started.values()) {
      const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
      // A shared list another mounted view observes keeps fetching for it.
      if (query?.state.fetchStatus === "fetching" && query.getObserversCount() === 0)
        void queryClient.cancelQueries({ queryKey: key, exact: true });
    }
    started.clear();
  };

  /** Counts the given types (all by default); `fresh` skips the cache, as a user refresh must. */
  const load = async (fresh = false, only: readonly ResourceTypeDef[] = types) => {
    force = fresh;
    if (only === types) {
      cancel();
      forgetObjects();
    }
    const abort = signal();
    for (const def of only) states[def.type] = { status: "loading", rows: 0 };
    await runLimited(
      only.map((def) => () => countOne(def, abort, fresh)),
      CONCURRENCY,
      abort,
    );
    if (abort.aborted) return;
    // Picks kept across a refresh are listed and read again.
    for (const def of only) {
      if (!picks.has(def.type)) continue;
      const items = await ensureItems(def);
      // A cancelled or failed relisting keeps the picks: a newer load or a retry owns them.
      if (abort.aborted) return;
      if (!items) continue;
      const present = new Set(items.map((item) => item.id));
      const kept = [...picks.get(def.type)!].filter((id) => present.has(id));
      if (kept.length) picks.set(def.type, new Set(kept));
      else picks.delete(def.type);
    }
    rebuildRequired();
  };

  /** Drops every pick and read object, for an org switch. */
  const reset = () => {
    cancel();
    picks.clear();
    forgetObjects();
  };

  const isSelectable = (type: string) => {
    const state = states[type];
    return state?.status === "ready" && state.count > 0;
  };

  /** Picks or drops every object of each type. */
  const setSelected = async (list: readonly ResourceTypeDef[], value: boolean) => {
    for (const def of list) {
      if (!value) {
        picks.delete(def.type);
        stopType(def.type);
        listing.delete(def.type);
        continue;
      }
      if (!isSelectable(def.type)) continue;
      const items = await ensureItems(def);
      if (items?.length) picks.set(def.type, new Set(items.map((item) => item.id)));
    }
  };

  /** Picks or drops single objects of one type. */
  const setObjects = (def: ResourceTypeDef, ids: readonly string[], value: boolean) => {
    const next = new Set(picks.get(def.type));
    for (const id of ids) {
      if (value) next.add(id);
      else next.delete(id);
    }
    if (next.size) picks.set(def.type, next);
    else picks.delete(def.type);
  };

  /** Lists a type's objects so the user can pick some, without reading them in full. */
  const expand = (def: ResourceTypeDef) => ensureItems(def);

  const retry = async (def: ResourceTypeDef) => {
    const status = states[def.type]?.status;
    if (status === "error" || status === "unavailable") {
      await load(true, [def]);
      return;
    }
    force = true;
    forgetObjects([def.type]);
    if (!itemsOf(def.type)) {
      const items = await ensureItems(def);
      // Picks kept through a failed relisting are trimmed to what still exists.
      if (items && picks.has(def.type)) {
        const present = new Set(items.map((item) => item.id));
        const kept = [...picks.get(def.type)!].filter((id) => present.has(id));
        if (kept.length) picks.set(def.type, new Set(kept));
        else picks.delete(def.type);
      }
    }
    rebuildRequired();
  };

  /** Per type: how many picked objects there are, and whether the type is all, part or none picked. */
  const pickState = (type: string): { picked: number; state: boolean | "indeterminate" } => {
    const picked = picks.get(type)?.size ?? 0;
    const state = states[type];
    const total = state?.status === "ready" ? (state.items?.length ?? state.count) : 0;
    if (picked === 0) return { picked, state: false };
    return { picked, state: picked >= total ? true : "indeterminate" };
  };

  const isPicked = (type: string, id: string) => picks.get(type)?.has(id) ?? false;

  /** Types with at least one exported object. */
  const selected = computed(
    () => new Set(types.filter((def) => required.value.get(def.type)?.size).map((d) => d.type)),
  );

  /** Per type: progress while reading, then the read objects; a completed type's entry is reused. */
  const details = computed(() => {
    void progress.value;
    const out: Record<string, DetailState> = {};
    for (const [type, ids] of required.value) {
      if (typeErrors[type]) {
        out[type] = { status: "error", message: typeErrors[type] };
        continue;
      }
      const done = doneCounts.get(type) ?? 0;
      if (done < ids.size || listing.has(type)) {
        out[type] = { status: "loading", done, total: ids.size };
        continue;
      }
      let ready = readyStates.get(type);
      if (!ready) {
        const read = objects.get(type);
        const have = new Map<string, unknown>();
        for (const id of ids) if (read?.has(id)) have.set(id, read.get(id));
        ready = { status: "ready", objects: have, skipped: ids.size - have.size };
        readyStates.set(type, ready);
      }
      out[type] = ready;
    }
    for (const type of listing) out[type] ??= { status: "loading", done: 0, total: 0 };
    // A listing that failed for an expanded, unpicked type still needs its error and retry.
    for (const [type, message] of Object.entries(typeErrors))
      out[type] ??= { status: "error", message };
    return out;
  });

  const counting = computed(() =>
    types.some((def) => (states[def.type]?.status ?? "loading") === "loading"),
  );

  onBeforeUnmount(cancel);
  onDeactivated(cancel);
  // A read cut off by leaving the page resumes on return instead of spinning forever.
  onActivated(() => {
    if (controller) return;
    const cut = types.filter((def) => states[def.type]?.status === "loading");
    if (cut.length) void load(false, cut);
    else rebuildRequired();
  });

  return {
    states,
    details,
    selected,
    required,
    includeDependencies,
    load,
    reset,
    retry,
    cancel,
    expand,
    setSelected,
    setObjects,
    pickState,
    isPicked,
    isSelectable,
    counting,
  };
}
