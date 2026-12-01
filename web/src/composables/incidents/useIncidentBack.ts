import { useQuery } from "@tanstack/vue-query";
import { computed, ref, watch } from "vue";
import { useRoute, type LocationQuery } from "vue-router";
import { incidentContextsQuery, incidentQuery } from "@/services/incidents.queries";
import { validWindow, type IncidentWindow } from "@/utils/incidents/incidentWindow";
import { useIncidentDeclare } from "./useIncidentDeclare";

const HOUR_US = 3_600_000_000;

export function incidentBackPath(id: string, org: string, back: unknown): string {
  const path = `/incidents/${encodeURIComponent(id)}`;
  if (
    typeof back !== "string" ||
    !back.startsWith("/") ||
    back.startsWith("//") ||
    /[\\\s]/.test(back) ||
    back.split(/[?#]/, 1)[0] !== path
  ) {
    return path;
  }
  const url = new URL(back, "https://incident.invalid");
  const orgs = url.searchParams.getAll("org_identifier");
  if (orgs.length > 1 || (orgs.length === 1 && orgs[0] !== org)) return path;
  return back;
}

function windowFromQuery(query: LocationQuery, divisor: number): IncidentWindow | undefined {
  const hasStored = query.incident_from !== undefined && query.incident_to !== undefined;
  const from = hasStored ? query.incident_from : query.from;
  const to = hasStored ? query.incident_to : query.to;
  if (typeof from !== "string" || typeof to !== "string") return;
  const factor = !hasStored && Number(from) < 1e14 ? divisor : 1;
  const window = { start_us: Number(from) * factor, end_us: Number(to) * factor };
  return validWindow(window) ? window : undefined;
}

export function useIncidentBack(page?: "logs" | "traces" | "dashboard") {
  const route = useRoute();
  const { enabled, org } = useIncidentDeclare();
  const id = computed(() => {
    const value = route.query.incident;
    return enabled.value &&
      typeof value === "string" &&
      /^[\w-]+$/.test(value) &&
      (!route.query.org_identifier || route.query.org_identifier === org.value)
      ? value
      : "";
  });
  const query = useQuery(() => ({
    ...incidentQuery(org.value, id.value, true),
    enabled: !!id.value,
    retry: false,
  }));
  const incident = computed(() => {
    const result = query.data.value;
    if (!result || query.isError.value || result.org_id !== org.value || result.id !== id.value) {
      return;
    }
    return result;
  });
  const originalFromUrl = ref<IncidentWindow>();
  const mode = computed(() => (route.query.incident_window === "now" ? "now" : "original"));
  watch(
    [org, id, () => route.query.incident_back],
    () => {
      originalFromUrl.value = page
        ? windowFromQuery(route.query, page === "dashboard" ? 1000 : 1)
        : undefined;
    },
    { immediate: true },
  );
  const contexts = useQuery(() => ({
    ...incidentContextsQuery(org.value, id.value, true),
    enabled: !!page && !!incident.value && !originalFromUrl.value,
    retry: false,
  }));
  const original = computed(() => {
    if (originalFromUrl.value) return originalFromUrl.value;
    const context = contexts.data.value?.find((entry) => entry.role === "declared");
    if (!context) return;
    const window = { start_us: Number(context.start_at), end_us: Number(context.end_at) };
    return validWindow(window) ? window : undefined;
  });
  const back = computed(() => incidentBackPath(id.value, org.value, route.query.incident_back));

  function selectWindow(value: unknown): IncidentWindow | undefined {
    if (!page || !incident.value) return;
    if (value === "original") return original.value;
    if (value === "now") {
      const impactStart = incident.value.impact_start_at ?? incident.value.first_alert_at;
      const window = {
        start_us: Math.max(0, impactStart - HOUR_US),
        end_us: Date.now() * 1000,
      };
      if (!validWindow(window)) return;
      return window;
    }
    return undefined;
  }

  return { incident, original, mode, back, selectWindow };
}
