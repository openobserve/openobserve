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

import { computed, nextTick, reactive, ref, watch, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import config from "@/aws-exports";
import type { RcaFromCase } from "@/components/alerts/rca/rcaLight";
import { autoresolveIncidentQuery } from "@/services/autoresolve.queries";
import type { IncidentWithAlerts } from "@/services/incidents";

/** AutoResolve on this incident; without an answer it is off or refused, and nothing of it shows. */
export function useIncidentAutoResolve({
  org,
  incident,
  ready,
  openAnalysis,
}: {
  org: Ref<string>;
  incident: Ref<IncidentWithAlerts | null>;
  /** The page shows the incident, so the analysis can mount. */
  ready: Ref<boolean>;
  openAnalysis: () => void;
}) {
  const store = useStore();
  const router = useRouter();

  const response = useQuery(() =>
    Object.assign(autoresolveIncidentQuery(org.value, incident.value?.id ?? ""), {
      enabled:
        config.isEnterprise === "true" &&
        store.state.zoConfig?.autoresolve_enabled === true &&
        !!org.value &&
        !!incident.value?.id,
    }),
  );
  const liveRunId = computed(() => {
    const run = response.data.value?.run;
    return run?.live ? run.run_id : null;
  });
  const linkedCases = computed<RcaFromCase[]>(() =>
    (response.data.value?.linked_cases ?? []).map((linked) => ({
      id: linked.incident_id,
      title: linked.title || null,
      state: "ready",
    })),
  );

  const compose = ref(0);
  const composeAsked = ref(false);
  // The new-run box mounts with the loaded incident's analysis, so a request waits for both.
  watch(
    () => composeAsked.value && ready.value,
    async (now) => {
      if (!now) return;
      composeAsked.value = false;
      openAnalysis();
      await nextTick();
      compose.value++;
    },
  );
  const askCompose = () => {
    composeAsked.value = true;
  };

  /** Opens the live run, else the new-run box. */
  const triage = () => {
    if (!liveRunId.value) return askCompose();
    void router.push({
      name: "autoresolveRun",
      params: { id: liveRunId.value },
      query: { org_identifier: org.value },
    });
  };

  return reactive({
    shown: computed(() => !!response.data.value),
    liveRunId,
    linkedCases,
    /** Goes up once per request to open the new-run box. */
    compose,
    askCompose,
    triage,
  });
}
