import { computed, onScopeDispose, ref, watch, type Ref } from "vue";
import { useQuery, useQueryClient } from "@tanstack/vue-query";
import { resourceKeys, resourcesQuery } from "@/services/resources.queries";
import type {
  ResourceKind,
  ResourceSearchParams,
  ResourceSearchResponse,
  ResourceSource,
} from "@/ts/interfaces/resources";

let scopeSequence = 0;
// A denied or disabled source stays that way, so it is neither retried nor reported as incomplete.
export function retryable(source: ResourceSource) {
  return (
    source.status !== "complete" &&
    source.reason !== "disabled" &&
    source.reason !== "permission_denied"
  );
}
export function useResourceSearch(input: {
  open: Ref<boolean>;
  org: Ref<string>;
  subject: Ref<string>;
  query: Ref<string>;
  /** The type filters picked; none means every kind. */
  picked: Ref<ResourceKind[]>;
  /** The kinds this user's navigation shows; no pick searches only these. */
  kinds: Ref<ResourceKind[]>;
  /** Hits per kind; 20 when absent. */
  limit?: Ref<number>;
}) {
  const scope = ++scopeSequence;
  const limit = () => input.limit?.value ?? 20;
  const client = useQueryClient();
  const debouncing = ref(true);
  const params = ref<ResourceSearchParams>({ q: "", limit: 20 });
  const patches = ref<ResourceSearchResponse[]>([]);
  const retrying = ref(false);
  const retryError = ref<unknown>(null);
  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previousScope = resourceKeys.scope(input.org.value, input.subject.value, scope);
  const eligible = computed(
    () =>
      input.open.value &&
      !!input.org.value &&
      !!input.subject.value &&
      (input.picked.value.length > 0 ||
        (!!input.query.value.trim() && input.kinds.value.length > 0)),
  );
  // A query searches every kind at once, so picking types filters those hits instead of asking again.
  const types = computed<ResourceKind[] | null>(() => {
    if (!eligible.value) return null;
    return input.query.value.trim() && input.kinds.value.length
      ? input.kinds.value
      : input.picked.value;
  });
  const query = useQuery(() => ({
    ...resourcesQuery(input.org.value, input.subject.value, params.value, scope),
    enabled: eligible.value && !debouncing.value,
  }));
  const cancel = () => {
    clearTimeout(timer);
    void client.cancelQueries({ queryKey: previousScope });
    client.removeQueries({ queryKey: previousScope });
  };
  watch(
    [input.open, input.org, input.subject, input.query, () => types.value?.join(","), limit],
    () => {
      sequence += 1;
      debouncing.value = eligible.value;
      cancel();
      previousScope = resourceKeys.scope(input.org.value, input.subject.value, scope);
      patches.value = [];
      retryError.value = null;
      retrying.value = false;
      if (!eligible.value) return;
      timer = setTimeout(() => {
        params.value = { q: input.query.value.trim(), types: types.value ?? [], limit: limit() };
        debouncing.value = false;
      }, 200);
    },
    { immediate: true, flush: "sync" },
  );
  const data = computed<ResourceSearchResponse | undefined>(() => {
    if (!eligible.value || debouncing.value || !query.data.value) return undefined;
    return patches.value.reduce((base, patch) => {
      const types = new Set(patch.sources.map((s) => s.type));
      return {
        hits: [...base.hits.filter((h) => !types.has(h.type)), ...patch.hits],
        sources: [...base.sources.filter((s) => !types.has(s.type)), ...patch.sources],
        took_ms: patch.took_ms,
      };
    }, query.data.value);
  });
  /** Re-asks the retryable kinds, or only those of them in `only`. */
  const retryFailed = async (only?: ResourceKind[]) => {
    const failed =
      data.value?.sources
        .filter((s) => retryable(s) && (!only || only.includes(s.type)))
        .map((s) => s.type) ?? [];
    if (!failed.length || retrying.value) return;
    const token = sequence;
    retrying.value = true;
    retryError.value = null;
    try {
      const patch = await client.fetchQuery(
        resourcesQuery(
          input.org.value,
          input.subject.value,
          { ...params.value, types: failed },
          scope,
        ),
      );
      if (token === sequence) patches.value.push(patch);
    } catch (error) {
      if (token === sequence) retryError.value = error;
    } finally {
      if (token === sequence) retrying.value = false;
    }
  };
  onScopeDispose(cancel);
  return {
    data,
    pending: computed(
      () => (eligible.value && debouncing.value) || query.isFetching.value || retrying.value,
    ),
    error: computed(() =>
      eligible.value && !debouncing.value ? (retryError.value ?? query.error.value) : null,
    ),
    retryFailed,
    refetch: async () => {
      // Supersedes in-flight retries, whose older answers would cover the fresh one.
      sequence += 1;
      retrying.value = false;
      retryError.value = null;
      patches.value = [];
      return query.refetch();
    },
  };
}
