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
  captureRecentVisitScope,
  recordLoadedStream,
} from "@/components/commandPalette/useRecentlyViewed";
import { CancelledError } from "@tanstack/vue-query";
import { streamNameListQuery } from "@/services/stream.queries";
import { streamKeys } from "@/services/stream.querykeys";
import { onQueryPurge, queryClient } from "@/composables/query/queryClient";
import { useStore } from "vuex";
import StreamService from "@/services/stream";
import { computed, ComputedRef } from "vue";
import { deepCopy } from "@/utils/zincutils";
import { isUserDataStream } from "@/utils/internalStreams";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { TranslateFn, I18nText } from "@/types/i18n";

// The "all" read fetches only these types.
const ALL_STREAM_TYPES = [
  "logs",
  "metrics",
  "traces",
  "profiles",
  "enrichment_tables",
  "index",
  "metadata",
];

// Keep the HTTP status on the rejection: callers need it to tell a denial (403)
// apart from any other failure, and a bare Error would drop it.
const withResponse = (err: Error, source: any): Error =>
  Object.assign(err, { response: source?.response, status: source?.status });

// A cancelled fetch stays a CancelledError so callers can ignore superseded requests.
const toStreamError = (e: any): Error =>
  e instanceof CancelledError
    ? e
    : withResponse(
        new Error(
          e?.response?.data?.message ||
            e?.message ||
            (typeof e === "string" && e) ||
            "Stream request failed",
        ),
        e,
      );

// A prefetch is used once and expires, so it never stands in for a later, fresher read.
const SCHEMA_PREFETCH_TTL_MS = 30_000;
const SCHEMA_INFLIGHT_TTL_MS = 60_000;
const prefetchedSchemas = new Map<string, { at: number; request: Promise<any> }>();
const inFlightSchemas = new Map<string, { at: number; request: Promise<any> }>();
onQueryPurge(() => {
  prefetchedSchemas.clear();
  inFlightSchemas.clear();
});
const schemaPrefetchKey = (org: string, streamType: string, streamName: string) =>
  JSON.stringify([org, streamType, streamName]);

const useStreams = (t: TranslateFn) => {
  const store = useStore();

  const updateStreamsInStore = (streamType: string, streams: any) => {
    store.dispatch("streams/setStreams", { streamType, streams });
  };

  const updateStreamIndexMappingInStore = (streamIndexMapping: any) => {
    store.commit("streams/updateStreamIndexMapping", streamIndexMapping);
  };

  const updateStreamsFetchedInStore = (areAllStreamsFetched: any) => {
    store.commit("streams/updateStreamsFetched", areAllStreamsFetched);
  };

  const streamsCache: { [key: string]: ComputedRef<any> } = {
    logs: computed(() => store.state.streams.logs),
    metrics: computed(() => store.state.streams.metrics),
    traces: computed(() => store.state.streams.traces),
    enrichment_tables: computed(() => store.state.streams.enrichment_tables),
    index: computed(() => store.state.streams.index),
    metadata: computed(() => store.state.streams.metadata),
    profiles: computed(() => store.state.streams.profiles),
  };

  const getStreams = async (
    _streamName: string = "",
    schema: boolean,
    notify: boolean = true,
    force: boolean = false,
  ) => {
    return new Promise((resolve, reject) => {
      const streamName = _streamName || "all";

      // We don't fetch schema while fetching all streams or specific type all streams
      // So keeping it false, don't change this
      schema = false;
      const requestOrg = store.state.selectedOrganization.identifier;
      // A response for an org the user has left must not land in the store of the one they are on.
      const stillInOrg = () => store.state.selectedOrganization.identifier === requestOrg;
      void (async () => {
        try {
          // No global in-flight promise any more: each stream type is its own
          // query key, so concurrent callers share a request per type instead of
          // every type queueing behind whichever fetch started first.
          // `force` must reach the server: invalidate the cached list first, otherwise
          // the query would answer from cache and force would be a no-op.
          if (force) {
            if (streamName === "all") {
              await queryClient.invalidateQueries({ queryKey: streamKeys.all(requestOrg) });
            } else {
              // One type, exactly: a Metrics Explorer mount must not throw away the logs and traces lists too.
              await Promise.all([
                queryClient.invalidateQueries({
                  queryKey: streamKeys.nameList(requestOrg, streamName),
                  exact: true,
                }),
                queryClient.invalidateQueries({ queryKey: streamKeys.pagesAll(requestOrg) }),
              ]);
            }
          }
          // Always ask the query — it answers from cache while the list is fresh
          // and refetches once it is not. The toast is only for a cold read,
          // where there is nothing on screen to keep.
          const cold = !isStreamFetched(streamName || "all");
          const dismiss =
            notify && cold
              ? toast({
                  variant: "loading",
                  message: t("toastMessages.composables.pleaseWaitWhileLoadingStreams"),
                  timeout: 0,
                })
              : () => {};
          if (streamName === "all") {
            // As in RBAC there can be permission on certain types of streams
            // So here added some additional logic to handle those

            const streamList = ALL_STREAM_TYPES;

            // Every type, every time: each is its own query, so a fresh one
            // resolves from cache and only an expired one reaches the server.
            Promise.allSettled(
              streamList.map((streamType) =>
                queryClient.fetchQuery(streamNameListQuery(requestOrg, streamType)),
              ),
            )
              .then((results: any) => {
                if (stillInOrg()) {
                  results.forEach((result: any, index: number) => {
                    if (result.status === "fulfilled" && result.value?.length > 0) {
                      setStreams(streamList[index], result.value);
                    }
                  });

                  updateStreamsFetchedInStore(
                    streamList.every((stream) => !!streamsCache[stream].value),
                  );
                }

                dismiss();
                resolve(getAllStreamsPayload());
              })
              .catch((e: any) => {
                dismiss();
                reject(toStreamError(e));
              });
          } else {
            queryClient
              .fetchQuery(streamNameListQuery(requestOrg, _streamName))
              .then((list: any) => {
                if (stillInOrg()) setStreams(streamName, list);
                const streamData = {
                  name: streamName,
                  list,
                  schema: false,
                };
                dismiss();
                resolve(streamData);
              })
              .catch((e: any) => {
                dismiss();
                reject(toStreamError(e));
              });
          }
        } catch (e: any) {
          reject(toStreamError(e));
        }
      })();
    });
  };

  const getPaginatedStreams = async (
    _streamType: string = "",
    schema: boolean,
    notify: boolean = true,
    offset: number = 0,
    limit: number = 100,
    keyword: string = "",
    sort: string = "",
    asc: boolean = false,
  ) => {
    return new Promise((resolve, reject) => {
      const streamType = _streamType || "all";

      // We don't fetch schema while fetching all streams or specific type all streams
      // So keeping it false, don't change this
      schema = false;
      void (async () => {
        try {
          // Added adddtional check to fetch all streamstype separately if streamName is all
          const dismiss = notify
            ? toast({
                variant: "loading",
                message: t("toastMessages.composables.pleaseWaitWhileLoadingStreams"),
                timeout: 5000,
              })
            : () => {};

          const pageResponse = StreamService.nameList(
            store.state.selectedOrganization.identifier,
            _streamType,
            schema,
            offset,
            limit,
            keyword,
            sort,
            asc,
          );
          pageResponse
            .then((res: any) => {
              const streamData = {
                name: streamType,
                list: res.data.list,
                schema: false,
                total: res.data.total,
              };
              dismiss();
              resolve(streamData);
            })
            .catch((e: any) => {
              dismiss();
              reject(toStreamError(e));
            });
        } catch (e: any) {
          reject(toStreamError(e));
        }
      })();
    });
  };

  const getAllStreamsPayload = () => {
    const streamObject = getStreamPayload();
    streamObject.name = "all";
    streamObject.schema = false;

    ALL_STREAM_TYPES.forEach((key) => {
      streamObject.list.push(...(streamsCache[key].value?.list || []));
    });

    return streamObject;
  };

  const getStream = async (
    streamName: string,
    streamType: string,
    schema: boolean,
    force: boolean = false,
  ): Promise<any> => {
    const recentScope = captureRecentVisitScope();
    return new Promise((resolve, reject) => {
      void (async () => {
        if (!streamName || !streamType) {
          resolve(null);
        }

        // The type's list has to be in hand before indexing into it, and asking
        // unconditionally is what lets a stream added since the last read be
        // found — the query answers from cache while it is fresh.
        try {
          await getStreams(streamType, false);
        } catch (e: any) {
          reject(toStreamError(e));
        }

        try {
          if (
            streamsCache[streamType].value &&
            streamsCache[streamType].value?.list?.length &&
            Object.prototype.hasOwnProperty.call(
              store.state.streams.streamsIndexMapping[streamType],
              streamName,
            )
          ) {
            const streamIndex = store.state.streams.streamsIndexMapping[streamType][streamName];
            const hasSchema = !!streamsCache[streamType].value?.list[streamIndex]?.schema?.length;

            if ((schema && !hasSchema) || force) {
              try {
                const org = store.state.selectedOrganization.identifier;
                const key = schemaPrefetchKey(org, streamType, streamName);
                if (force) prefetchedSchemas.delete(key);
                const prefetched = force
                  ? undefined
                  : takePrefetchedSchema(org, streamType, streamName);
                const now = Date.now();
                const existing = force || prefetched ? undefined : inFlightSchemas.get(key);
                let request =
                  existing && now - existing.at < SCHEMA_INFLIGHT_TTL_MS
                    ? existing.request
                    : undefined;
                if (!request) {
                  const base = prefetched ?? StreamService.schema(org, streamName, streamType);
                  // Normalize once and write only if this request is still the active entry.
                  const tracked: Promise<any> = base
                    .then((res: any) => {
                      const fetched = removeSchemaFields(res.data);
                      if (inFlightSchemas.get(key)?.request === tracked) {
                        storeFetchedSchema(org, streamType, streamName, fetched);
                      }
                      return fetched;
                    })
                    .finally(() => {
                      if (inFlightSchemas.get(key)?.request === tracked) {
                        inFlightSchemas.delete(key);
                      }
                    });
                  inFlightSchemas.set(key, { at: now, request: tracked });
                  request = tracked;
                }
                const fetched = await request;
                if (fetched?.name) recordLoadedStream(recentScope, streamType, streamName);
                return resolve(fetched);
              } catch (err: any) {
                return reject(
                  withResponse(
                    new Error(
                      t("logStream.errorWhileFetchingSchema", {
                        message: err?.message || t("search.unknownError"),
                      }),
                    ),
                    err,
                  ),
                );
              }
            }
            const currentIndex = store.state.streams.streamsIndexMapping[streamType]?.[streamName];
            const loaded = streamsCache[streamType].value?.list[currentIndex];
            if (loaded?.name) recordLoadedStream(recentScope, streamType, streamName);
            return resolve(loaded || {});
          } else {
            // Stream not found in cache - reject with proper Error object
            // await StreamService.schema(
            //   store.state.selectedOrganization.identifier,
            //   streamName,
            //   streamType
            // )
            //   .then((res: any) => {
            //     addStream(res.data);
            //     const streamIndex = streamsIndexMapping[streamType][streamName];
            //     return resolve(streams[streamType].list[streamIndex]);
            //   })
            //   .catch(() => reject(new Error("Stream Not Found")));
            return reject(
              new Error(
                t("logStream.streamNotFoundForType", { stream: streamName, type: streamType }),
              ),
            );
          }
        } catch (e: any) {
          reject(toStreamError(e));
        }
      })();
    });
  };

  const takePrefetchedSchema = (org: string, streamType: string, streamName: string) => {
    const key = schemaPrefetchKey(org, streamType, streamName);
    const entry = prefetchedSchemas.get(key);
    if (!entry) return undefined;
    prefetchedSchemas.delete(key);
    return Date.now() - entry.at < SCHEMA_PREFETCH_TTL_MS ? entry.request : undefined;
  };

  /** Starts a stream's schema request before its stream list arrives; getStream() uses it instead of asking again. */
  const prefetchStreamSchema = (streamName: string, streamType: string) => {
    const org = store.state.selectedOrganization?.identifier;
    if (!streamName || !streamType || !org) return;
    const now = Date.now();
    for (const [key, entry] of prefetchedSchemas) {
      if (now - entry.at >= SCHEMA_PREFETCH_TTL_MS) prefetchedSchemas.delete(key);
    }
    const key = schemaPrefetchKey(org, streamType, streamName);
    const active = inFlightSchemas.get(key);
    if (prefetchedSchemas.has(key) || (active && now - active.at < SCHEMA_INFLIGHT_TTL_MS)) return;
    const mapping = store.state.streams?.streamsIndexMapping?.[streamType];
    if (mapping && Object.prototype.hasOwnProperty.call(mapping, streamName)) {
      if (streamsCache[streamType]?.value?.list?.[mapping[streamName]]?.schema?.length) return;
    }
    // The URL may name a stream the user cannot read; the stream list reports that, not a toast from here.
    const request = StreamService.schema(org, streamName, streamType, { silentForbidden: true });
    request.catch(() => {
      if (prefetchedSchemas.get(key)?.request === request) prefetchedSchemas.delete(key);
    });
    prefetchedSchemas.set(key, { at: now, request });
  };

  const getMultiStreams = async (
    _streams: Array<{
      streamName: string;
      streamType: string;
      schema: boolean;
    }>,
  ): Promise<any[]> => {
    return Promise.all(
      _streams.map(async ({ streamName, streamType, schema }) => {
        // Return null immediately if either streamName or streamType is not provided.
        if (!streamName || !streamType) {
          return null;
        }

        try {
          // Check if the stream exists and has been indexed.
          if (
            streamsCache[streamType].value &&
            streamsCache[streamType].value?.list.length &&
            Object.prototype.hasOwnProperty.call(
              store.state.streams.streamsIndexMapping[streamType],
              streamName,
            )
          ) {
            const streamIndex = store.state.streams.streamsIndexMapping[streamType][streamName];
            const hasSchema = !!streamsCache[streamType].value?.list[streamIndex]?.schema;

            // If schema is requested but not present, fetch and update it.
            if (schema && !hasSchema) {
              const org = store.state.selectedOrganization.identifier;
              const fetchedStream = await StreamService.schema(org, streamName, streamType);
              const fetched = removeSchemaFields(fetchedStream.data);
              if (!storeFetchedSchema(org, streamType, streamName, fetched)) return fetched;
            }
          }

          // Return the stream object (with or without updated schema).
          const streamIndex = store.state.streams.streamsIndexMapping[streamType][streamName];
          return streamsCache[streamType].value?.list?.[streamIndex] || {};
        } catch (e: any) {
          // Use reject in Promise.all to catch errors specifically.
          throw toStreamError(e);
        }
      }),
    );
  };

  function removeSchemaFields(streamData: any) {
    if (streamData.schema) {
      const isRemoved = (field: any) =>
        field.name === "_o2_id" || field.name === "_original" || field.name === "_all_values";
      streamData.removedSchemaFields = streamData.schema
        .filter(isRemoved)
        .map((field: any) => ({ name: field.name, type: field.type }));
      streamData.schema = streamData.schema.filter((field: any) => !isRemoved(field));
    }
    return streamData;
  }

  // The list can be replaced while a schema read is in flight (org switch or refetch), so the write re-checks the org and re-reads the index.
  function storeFetchedSchema(org: string, streamType: string, streamName: string, data: any) {
    const index = store.state.streams.streamsIndexMapping[streamType]?.[streamName];
    const list = streamsCache[streamType].value;
    if (store.state.selectedOrganization.identifier !== org || index === undefined || !list?.list)
      return false;
    const streamList = deepCopy(list);
    streamList.list[index] = data;
    updateStreamsInStore(streamType, streamList);
    return true;
  }

  const isStreamFetched = (streamType: string) => {
    let isStreamFetched = false;
    if (streamType === "all") {
      isStreamFetched = store.state.streams.areAllStreamsFetched;
    } else {
      isStreamFetched = !!streamsCache[streamType]?.value?.list;
    }

    return isStreamFetched;
  };

  // "all" is one query per type, so its age is the oldest of them.
  const getStreamsFetchedAt = async (streamType: string = "all"): Promise<number | undefined> => {
    const org = store.state.selectedOrganization.identifier;
    const types = streamType === "all" ? ALL_STREAM_TYPES : [streamType];
    const times = types
      .map((type) => queryClient.getQueryState(streamKeys.nameList(org, type))?.dataUpdatedAt)
      .filter((t): t is number => !!t);
    return times.length ? Math.min(...times) : undefined;
  };

  // No "already fetched" bail-out: the caller only reaches here with a list the
  // query just produced, and refusing to store it would discard a refetch.
  const setStreams = (streamName: string = "all", streamList: any[] = []) => {
    // only user data flips the flag: internal streams such as usage exist before any ingest
    if (
      !store.state.organizationData.isDataIngested &&
      streamList.some((s) => isUserDataStream(s, streamName))
    )
      store.dispatch("setIsDataIngested", true);

    const streamObject = getStreamPayload();
    streamObject.name = streamName;
    streamObject.list = streamList;
    streamObject.schema = false;

    // If the stream name is all, then we need to store each type of stream separately manually
    if (streamName === "all") {
      Object.keys(streamsCache).forEach((key) => {
        updateStreamsInStore(key, {});
      });

      streamList.forEach((stream: any) => {
        if (streamsCache[stream.stream_type].value) {
          const streamList = deepCopy(streamsCache[stream.stream_type].value || {});
          streamList.list.push(stream);
          updateStreamsInStore(stream.stream_type, streamList);
        } else {
          updateStreamsInStore(stream.stream_type, {
            name: stream.stream_type,
            list: [stream],
            schema: false,
          });
        }
      });
    } else {
      updateStreamsInStore(streamName, deepCopy(streamObject));
    }

    // Mapping stream index for each stream type
    if (streamName === "all") {
      updateStreamIndexMappingInStore({});
      Object.keys(streamsCache).forEach((key) => {
        const streamIndexMapping = deepCopy(store.state.streams.streamsIndexMapping || {});
        streamIndexMapping[key] = {};

        streamsCache[key].value?.list?.forEach((stream: any, index: number) => {
          streamIndexMapping[key][stream.name] = index;
        });
        updateStreamIndexMappingInStore(streamIndexMapping || {});
      });
    } else {
      const streamIndexMapping = deepCopy(store.state.streams.streamsIndexMapping || {});
      streamIndexMapping[streamName] = {};
      streamsCache[streamName].value?.list?.forEach((stream: any, index: number) => {
        streamIndexMapping[streamName][stream.name] = index;
      });
      updateStreamIndexMappingInStore(streamIndexMapping);
    }

    return streamObject;
  };

  const getStreamPayload = () => {
    return {
      name: "",
      list: [],
      schema: false,
    } as {
      name: string;
      list: any;
      schema: boolean;
    };
  };

  // Don't add delete log here, it will create issue
  // This method is to remove specific stream from cache
  const removeStream = (streamName: string, streamType: string) => {
    const org = store.state.selectedOrganization.identifier;
    // Ahead of the early return: the cached name list and page entries hold the deleted row whether Vuex does or not.
    void queryClient.invalidateQueries({ queryKey: streamKeys.all(org) });

    const indexMapping = store.state.streams.streamsIndexMapping[streamType];

    // Bail out safely when the mapping/cache for this type isn't populated.
    if (!indexMapping || !streamsCache[streamType]) {
      return;
    }

    if (Object.prototype.hasOwnProperty.call(indexMapping, streamName)) {
      const indexToRemove = store.state.streams.streamsIndexMapping[streamType][streamName];

      // Deleting stream index that was mapped
      delete store.state.streams.streamsIndexMapping[streamType][streamName];

      // TODO OK : Remove the multiple updates to store
      if (indexToRemove >= 0 && indexToRemove < streamsCache[streamType].value?.list?.length) {
        for (let i = indexToRemove; i < streamsCache[streamType].value?.list?.length - 1; i++) {
          // Shift each element one position to the left
          const streamList = deepCopy(streamsCache[streamType].value?.list || []);
          streamList[i] = streamList[i + 1];

          const streamIndexMapping = deepCopy(store.state.streams.streamsIndexMapping || {});
          streamIndexMapping[streamType][streamList[i].name] = i;

          updateStreamIndexMappingInStore(streamIndexMapping);
        }
        // Remove the last element since it's now duplicated
        const streamList = deepCopy(streamsCache[streamType].value || {});
        streamList.list.length = streamList.list.length - 1;
        updateStreamsInStore(streamType, streamList);
      }
    }
  };

  const addStream = async (stream: any) => {
    if (
      !!streamsCache[stream.stream_type] &&
      store.state.streams.streamsIndexMapping[stream.stream_type][stream.name] >= 0
    )
      return;

    // If that stream type is not present create that stream
    if (!streamsCache[stream.stream_type]) {
      getStream(stream.name, stream.stream_type, true);
    } else {
      const streamList = deepCopy(streamsCache[stream.stream_type].value || {});
      streamList.list.push(stream);

      const streamIndexMapping = deepCopy(store.state.streams.streamsIndexMapping);
      streamIndexMapping[stream.stream_type][stream.name] = streamList.list.length - 1;

      updateStreamIndexMappingInStore(streamIndexMapping);
      updateStreamsInStore(stream.stream_type, streamList);
    }
  };

  const resetStreams = () => {
    Object.keys(streamsCache).forEach((key) => {
      updateStreamsInStore(key, null);
    });
    updateStreamIndexMappingInStore({});
    updateStreamsFetchedInStore(false);
    store.dispatch("setIsDataIngested", false);
  };

  function compareArrays(previousArray: any, currentArray: any) {
    const add = [];
    const remove = [];

    // Convert previousArray into a map for easy lookup
    const previousMap = new Map();
    for (const key in previousArray) {
      const prevItem = previousArray[key];
      previousMap.set(prevItem.field, prevItem);
    }

    // Convert currentArray into a map for easy lookup
    const currentMap = new Map();
    for (const currentItem of currentArray) {
      currentMap.set(currentItem.field, currentItem);
    }

    // Check for items in currentArray that are not in previousArray
    for (const currentItem of currentArray) {
      const prevItem = previousMap.get(currentItem.field);
      if (!prevItem || !deepEqual(currentItem, prevItem)) {
        add.push(currentItem);
      }
    }

    // Check for items in previousArray that are not in currentArray
    for (const [field, prevItem] of previousMap) {
      const currentItem = currentMap.get(field);
      if (!currentItem || !deepEqual(prevItem, currentItem)) {
        remove.push(prevItem);
      }
    }

    return { add, remove };
  }

  // Helper function to deeply compare two objects, considering the "types" object and ignoring the "disabled" attribute
  function deepEqual(objA: any, objB: any) {
    if (typeof objA !== "object" || typeof objB !== "object" || objA === null || objB === null) {
      return objA === objB;
    }

    const keysA = Object.keys(objA);
    const keysB = Object.keys(objB);

    if (keysA.length !== keysB.length) return false;

    for (const key of keysA) {
      if (typeof objA[key] === "object" && typeof objB[key] === "object") {
        if (!deepEqual(objA[key], objB[key])) return false;
      } else if (objA[key] !== objB[key]) {
        return false;
      }
    }

    return true;
  }

  const getUpdatedSettings = (previousSettings: any, currentSettings: any) => {
    const attributesToCompare: Array<string> = [
      "fields",
      "partition_keys",
      "index_fields",
      "full_text_search_keys",
      "bloom_filter_fields",
      "defined_schema_fields",
      "extended_retention_days",
      "pattern_associations",
    ];

    let updatedSettings: any = {};
    updatedSettings = { ...currentSettings };

    attributesToCompare.forEach((attribute) => {
      const previousArray =
        Array.isArray(previousSettings[attribute]) ||
        typeof previousSettings[attribute] === "object"
          ? previousSettings[attribute]
          : [];
      const currentArray =
        Array.isArray(currentSettings[attribute]) || typeof currentSettings[attribute] === "object"
          ? currentSettings[attribute]
          : [];

      let add: any[] = [];
      let remove: any[] = [];

      if (
        attribute === "partition_keys" &&
        typeof previousArray === "object" &&
        typeof currentArray === "object"
      ) {
        const result: any = compareArrays(previousArray, currentArray);
        add = result.add;
        remove = result.remove;
        remove = remove.filter((item: any) => {
          const isInAdd = add.some((addItem: any) => addItem.field === item.field);

          // Only keep in `remove` if not in `add` and `disabled` is false
          return !isInAdd && item.disabled === false;
        });
      } else if (attribute === "extended_retention_days") {
        add = currentArray.filter(
          (currentItem: any) =>
            !previousArray.some(
              (previousItem: any) => JSON.stringify(currentItem) === JSON.stringify(previousItem),
            ),
        );
        remove = previousArray.filter(
          (previousItem: any) =>
            !currentArray.some(
              (currentItem: any) => JSON.stringify(previousItem) === JSON.stringify(currentItem),
            ),
        );
      } else if (attribute === "pattern_associations") {
        const result: any = comparePatternAssociations(previousArray, currentArray);
        add = result.add;
        remove = result.remove;
      } else {
        // For other attributes, do a simple array comparison
        add = currentArray.filter((item: any) => !previousArray.includes(item));
        remove = previousArray.filter((item: any) => !currentArray.includes(item));
      }

      // Add the _add and _remove arrays to the result
      updatedSettings[`${attribute}`] = { add: add, remove: remove };
    });

    return updatedSettings;
  };

  const resetStreamType = (streamType: string = "") => {
    try {
      if (streamType != "" && Object.hasOwn(streamsCache, streamType)) {
        updateStreamsInStore(streamType, {});
      }
    } catch (e) {
      console.log("Error while clearing local cache for stream type.", e);
    }
  };
  //ths is the type of the pattern associations
  //this is used to compare the pattern associations in the settings
  type Pattern = {
    field: string;
    pattern_name: string;
    pattern_id: string;
    policy: string;
    apply_at?: string | null; // Optional or nullable
    pattern: string;
    description?: I18nText;
  };

  //this function is used to compare the pattern associations
  //so we compare array of objects and check if the pattern_id and field are same why both -> sometimes we are getting same pattern_id but different field
  //if they are same then we consider them as same
  //otherwise we consider them as different
  //this is used to compare the pattern associations in the settings
  const comparePatternAssociations = (prev: Pattern[], curr: Pattern[]) => {
    const isSame = (a: Pattern, b: Pattern) => {
      // If apply_at is undefined/null in either object, consider them the same
      //because some times user might not select the apply_at value while updating the already applied pattern
      //so instead of sending undefined/null we dont consider them as different
      if (!a.apply_at || !b.apply_at) {
        return a.pattern_id === b.pattern_id && a.field === b.field && a.policy === b.policy;
      }
      return (
        a.pattern_id === b.pattern_id &&
        a.field === b.field &&
        a.policy === b.policy &&
        a.apply_at === b.apply_at
      );
    };

    const add = curr.filter((currItem) => !prev.some((prevItem) => isSame(currItem, prevItem)));

    const remove = prev.filter((prevItem) => !curr.some((currItem) => isSame(currItem, prevItem)));

    return { add, remove };
  };

  const isStreamExists = (streamName: string, streamType: string) => {
    try {
      // Check if the required objects exist before accessing them
      if (!store.state?.streams?.streamsIndexMapping?.[streamType]) {
        return false;
      }

      return Object.prototype.hasOwnProperty.call(
        store.state.streams.streamsIndexMapping[streamType],
        streamName,
      );
    } catch (error) {
      console.warn("Error checking if stream exists:", error);
      return false;
    }
  };

  const addNewStreams = (streamType: string, streamList: any[]) => {
    // Don't seed the cache with partial results — only merge into an
    // already-populated cache. Otherwise a paginated fetch (e.g. from the
    // streams management page) would prevent a full fetch on the logs page.
    if (!streamsCache[streamType]?.value?.list) return;

    // Check if stream exist in store, if not then add it
    const streamsToAdd = [...(streamsCache[streamType].value?.list || [])];

    streamList.forEach((stream) => {
      if (!isStreamExists(stream.name, streamType)) {
        streamsToAdd.push(stream);
      }
    });

    if (streamsToAdd.length > 0) {
      setStreams(streamType, streamsToAdd);
    }
  };

  return {
    getStreams,
    getStream,
    prefetchStreamSchema,
    setStreams,
    getMultiStreams,
    resetStreams,
    removeStream,
    addStream,
    getUpdatedSettings,
    resetStreamType,
    getPaginatedStreams,
    isStreamExists,
    isStreamFetched,
    getStreamsFetchedAt,
    addNewStreams,
    // Internal functions exposed for testing
    updateStreamsInStore,
    updateStreamIndexMappingInStore,
    updateStreamsFetchedInStore,
    getAllStreamsPayload,
    removeSchemaFields,
    getStreamPayload,
    compareArrays,
    deepEqual,
    comparePatternAssociations,
  };
};

export default useStreams;
