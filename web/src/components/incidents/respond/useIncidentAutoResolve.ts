import { useQuery } from "@tanstack/vue-query";
import { computed, watch, type Ref } from "vue";
import { autoresolveErrorStatus, type AutoResolveRun } from "@/services/autoresolve";
import {
  autoresolveIncidentQuery,
  autoresolveRunDetailQuery,
} from "@/services/autoresolve.queries";

const refreshInterval = 15_000;
const unavailable = (error: unknown) => [401, 403, 404].includes(autoresolveErrorStatus(error));

export function useIncidentAutoResolve(
  org: Ref<string>,
  id: Ref<string>,
  enabled: Ref<boolean>,
  open: Ref<boolean>,
) {
  const incidentRun = useQuery(() => ({
    ...autoresolveIncidentQuery(org.value, id.value),
    enabled: enabled.value,
    retry: false,
    refetchInterval: ({ state }) =>
      !unavailable(state.error) && (open.value || state.data?.run?.live) ? refreshInterval : false,
  }));
  const linked = computed(() =>
    enabled.value && !unavailable(incidentRun.error.value)
      ? incidentRun.data.value?.run
      : undefined,
  );
  const detail = useQuery(() => ({
    ...autoresolveRunDetailQuery(org.value, linked.value?.run_id ?? "", true),
    enabled: !!linked.value,
    retry: false,
    refetchInterval: ({ state }) =>
      !unavailable(state.error) && linked.value?.live ? refreshInterval : false,
  }));
  watch(
    () => linked.value?.state,
    (next, previous) => {
      if (next && previous && !unavailable(detail.error.value))
        void detail.refetch({ cancelRefetch: false });
    },
  );
  const run = computed(() => {
    const data = detail.data.value;
    if (!linked.value || unavailable(detail.error.value) || data?.id !== linked.value.run_id)
      return;
    if (data.incident !== undefined && (data.incident?.id !== id.value || !data.incident.phase))
      return;
    // The incident projection can advance before the detail refresh returns.
    if (linked.value.state !== data.state && data.state === "waiting_approval") return;
    return data;
  });

  async function refresh() {
    if (!enabled.value) return;
    const linkedId = linked.value?.run_id;
    const next = await incidentRun.refetch({ cancelRefetch: false });
    if (linkedId && next.data?.run?.run_id === linkedId)
      await detail.refetch({ cancelRefetch: false });
  }

  return {
    run,
    inFlightSteps: computed(() => linked.value?.in_flight_steps ?? run.value?.in_flight_steps ?? 0),
    refresh,
  };
}

export function recoveryReplan(run: AutoResolveRun | undefined) {
  if (run?.state !== "investigating") return;
  const previous = run.plan_history?.findLast(({ attempt }) => !!attempt);
  if (previous?.attempt?.replanned_by !== "system:relapse") return;
  return {
    note: previous.attempt.replan_note,
    fix: previous.options.find(({ id }) => id === previous.attempt?.option_id)?.title,
    agentVerdict: previous.attempt.verdict,
    agentCheckedAt: previous.attempt.ended_at_us,
  };
}

export function autoResolveRunRoute(org: string, id: string) {
  return { name: "autoresolveRun", params: { id }, query: { org_identifier: org } };
}
