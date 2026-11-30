import { computed, shallowRef } from "vue";
import type { LocationQuery } from "vue-router";
import { useStore } from "vuex";
import config from "@/aws-exports";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import type { IncidentCapture } from "@/utils/incidents/declare/capture";

type IncidentOverlayRequest = {
  org: string;
  captures: IncidentCapture[];
  anchor?: HTMLElement;
} & ({ kind: "declare" } | { kind: "add"; id: string; displayId: string });

export const incidentOverlayRequest = shallowRef<IncidentOverlayRequest>();

export function incidentReturnQuery(query: LocationQuery | undefined): Record<string, string> {
  if (typeof query?.incident !== "string") return {};
  const carried: Record<string, string> = {};
  for (const key of [
    "incident",
    "incident_back",
    "incident_from",
    "incident_to",
    "incident_window",
  ]) {
    const value = query[key];
    if (typeof value === "string") carried[key] = value;
  }
  return carried;
}

export function useIncidentDeclare() {
  const store = useStore();
  const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
  const enabled = computed(
    () =>
      (config.isEnterprise === "true" || config.isCloud === "true") &&
      !!org.value &&
      store.state.zoConfig?.incidents_enabled === true &&
      store.state.zoConfig?.incidents_v2_enabled === true,
  );
  const canDeclare = computed(
    () =>
      enabled.value &&
      ((fullConfigLoad.loadedOrg === org.value && store.state.zoConfig?.is_org_admin === true) ||
        ["editor", "root"].includes(
          String(store.state.currentuser?.role ?? store.state.userInfo?.role ?? "").toLowerCase(),
        )),
  );
  return { org, enabled, canDeclare };
}
