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

import { computed, reactive, ref, watch, type Ref } from "vue";
import { useStore } from "vuex";
import { queryClient } from "@/composables/query/queryClient";
import type { IncidentWithAlerts } from "@/services/incidents";
import { oncallTeamsQuery, responsesForIncidentQuery } from "@/services/oncall.queries";
import { oncallKeys } from "@/services/oncall.querykeys";
import type { OnCallResponse } from "@/ts/interfaces/oncall";
import { useI18nTyped } from "@/types/i18n";

/** `off`: on-call is not available here, so nothing may be said about who was paged. */
export type IncidentOnCallStatus = "off" | "loading" | "ready" | "failed";

/** Who the incident paged: the owner's record, the impacted teams' records and their team names. */
export function useIncidentOnCall(org: Ref<string>, incident: Ref<IncidentWithAlerts | null>) {
  const { t } = useI18nTyped();
  const store = useStore();

  const responses = ref<OnCallResponse[]>([]);
  const teamNames = ref<Record<string, string>>({});
  const status = ref<IncidentOnCallStatus>("off");
  // With on-call off the route is unregistered, and cloud answers it with a 401 that logs the user out.
  const enabled = computed(() => store.state.zoConfig?.oncall_enabled === true);

  let generation = 0;

  const readTeamNames = async (orgId: string, records: OnCallResponse[]) => {
    if (!records.some((record) => record.team_id)) return {};
    try {
      const teams = await queryClient.fetchQuery(oncallTeamsQuery(orgId));
      return Object.fromEntries(teams.map((team) => [team.id, team.name]));
    } catch (error) {
      // The ids still render: a failed lookup must not blank the panel.
      console.warn("Failed to load the on-call team names:", error);
      return {};
    }
  };

  /** `quiet` keeps what is shown when the read fails, for a refresh nobody asked for. */
  const load = async (quiet = false) => {
    const current = ++generation;
    const incidentId = incident.value?.id;
    if (!enabled.value || !org.value || !incidentId) {
      responses.value = [];
      status.value = "off";
      return;
    }
    if (status.value !== "ready") status.value = "loading";
    try {
      const records = await queryClient.fetchQuery(
        responsesForIncidentQuery(org.value, incidentId),
      );
      if (current !== generation) return;
      responses.value = records;
      status.value = "ready";
      const names = await readTeamNames(org.value, records);
      if (current === generation) teamNames.value = names;
    } catch (error) {
      if (current !== generation) return;
      console.warn("Failed to load the incident's pages:", error);
      if (quiet && status.value === "ready") return;
      responses.value = [];
      status.value = "failed";
    }
  };

  watch(
    () => incident.value?.id,
    () => {
      responses.value = [];
      status.value = "off";
      void load();
    },
    { immediate: true },
  );

  const refresh = async () => {
    const incidentId = incident.value?.id;
    if (!enabled.value || !incidentId) return;
    const keys = [
      oncallKeys.responsesForIncident(org.value, incidentId),
      ...responses.value.map((record) => oncallKeys.response(org.value, record.id)),
    ];
    await Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    await load(true);
  };

  // The owner fixes the thing, a liaison contains the blast radius: the owner's record leads.
  const response = computed(
    () =>
      responses.value.find((record) => record.responder_role !== "impacted") ??
      responses.value[0] ??
      null,
  );
  const liaisons = computed(() =>
    responses.value.filter((record) => record.id !== response.value?.id),
  );
  // A page nothing routed has no team, so it reads as unrouted rather than as a blank name.
  const teamNameFor = (teamId: string | null): string =>
    teamId ? (teamNames.value[teamId] ?? teamId) : String(t("oncall.statUnrouted"));

  return reactive({
    status,
    response,
    responses,
    liaisons,
    teamNameFor,
    reload: () => load(),
    refresh,
  });
}

export type IncidentOnCallView = ReturnType<typeof useIncidentOnCall>;
