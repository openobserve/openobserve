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

import { mutationOptions, queryOptions } from "@tanstack/vue-query";
import oncallService, { RESPONSE_PAGE_LIMIT } from "./oncall";
import { incidentKeys } from "./incidents.querykeys";
import { oneAckScopes } from "./alerts.querykeys";
import { oncallKeys } from "./oncall.querykeys";
import { configKeys } from "./config.querykeys";
import { configFullQuery } from "./config.queries";
import { queryClient } from "@/composables/query/queryClient";
import store from "@/stores";
import {
  LIVE_STALE_TIME,
  MEDIUM_STALE_TIME,
  NORMAL_STALE_TIME,
} from "@/composables/query/cachePolicy";
import type {
  CauseGroup,
  Contact,
  CoverageGaps,
  EscalationProgress,
  EscalationProgressEntry,
  MyDeliveries,
  MyOnCall,
  OnCallPolicy,
  OnCallPosition,
  OnCallResponse,
  OnCallResponseReport,
  OnCallSchedule,
  OnCallTeam,
  OnCallTeamContext,
  OnCallTeamMember,
  Override,
  OwnershipRule,
  OwnershipStats,
  DeviceView,
  PairingCreated,
  PairingStatus,
  PresetDescriptor,
  ResolvedSegment,
  Rotation,
  PutTelephonyBody,
  RoutingConfig,
  SetTeamChannelBody,
  TeamLoad,
  TelephonyStatus,
  TelephonyView,
  TeamOverview,
  Unavailability,
} from "@/ts/interfaces/oncall";
import { holderStretches, pairingPolls } from "@/utils/oncall";
import type { OncallTeamRoom } from "@/utils/slackAppDestination";

/// Derived from the service so a new filter cannot silently fall out of the key.
type ResponseFilters = Omit<Parameters<typeof oncallService.listResponses>[0], "org_identifier">;
type UnroutedFilters = Omit<Parameters<typeof oncallService.unroutedSignals>[0], "org_identifier">;
type MyDeliveriesFilters = Omit<Parameters<typeof oncallService.myDeliveries>[0], "org_identifier">;

/**
 * The org's on-call teams. A catalogue read by nine screens — the teams pages,
 * the response views, and three alert surfaces that only want a team's NAME —
 * so one entry serves all of them instead of a request per screen.
 */
export const oncallTeamsQuery = (org: string) =>
  queryOptions({
    queryKey: oncallKeys.teams(org),
    queryFn: async (): Promise<OnCallTeam[]> =>
      (await oncallService.listTeams({ org_identifier: org })).data ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

/** Each team's room destinations; only the Slack app form reads it, so the per-team reads stay off the common path. */
export const oncallTeamRoomsQuery = (org: string) =>
  queryOptions({
    queryKey: oncallKeys.teamRooms(org),
    queryFn: async (): Promise<OncallTeamRoom[]> => {
      const teams = (await oncallService.listTeams({ org_identifier: org })).data ?? [];
      return Promise.all(
        teams.map(async (team) => {
          const res = await oncallService.getTeamChannel({
            org_identifier: org,
            team_id: team.id,
          });
          return {
            team_id: team.id,
            team_name: team.name,
            destinations: res.data?.destinations ?? [],
          };
        }),
      );
    },
    staleTime: NORMAL_STALE_TIME,
  });

/**
 * The org's catch-all team. Three components ask for it independently and two
 * of them render on the Routing screen at once, so a shared entry is what stops
 * the pair disagreeing the moment one writes it.
 */
export const routingConfigQuery = (org: string) =>
  queryOptions({
    queryKey: oncallKeys.routingConfig(org),
    queryFn: async (): Promise<RoutingConfig | null> =>
      (await oncallService.getRoutingConfig({ org_identifier: org })).data ?? null,
    staleTime: NORMAL_STALE_TIME,
  });

export const oncallTeamQuery = (org: string, teamId: string) =>
  queryOptions({
    queryKey: oncallKeys.team(org, teamId),
    queryFn: async (): Promise<OnCallTeam | null> =>
      (await oncallService.getTeam({ org_identifier: org, team_id: teamId })).data ?? null,
    staleTime: NORMAL_STALE_TIME,
  });

export const teamMembersQuery = (org: string, teamId: string) =>
  queryOptions({
    queryKey: oncallKeys.members(org, teamId),
    queryFn: async (): Promise<OnCallTeamMember[]> =>
      (await oncallService.listMembers({ org_identifier: org, team_id: teamId })).data ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

export const teamScheduleQuery = (org: string, teamId: string) =>
  queryOptions({
    queryKey: oncallKeys.schedule(org, teamId),
    queryFn: async (): Promise<OnCallSchedule | null> =>
      (await oncallService.getSchedule({ org_identifier: org, team_id: teamId })).data ?? null,
    staleTime: NORMAL_STALE_TIME,
  });

export const teamPolicyQuery = (org: string, teamId: string) =>
  queryOptions({
    queryKey: oncallKeys.policy(org, teamId),
    queryFn: async (): Promise<OnCallPolicy | null> =>
      (await oncallService.getPolicy({ org_identifier: org, team_id: teamId })).data ?? null,
    staleTime: NORMAL_STALE_TIME,
  });

/** The server-shipped catalogue of schedule shapes — the same four for every org. */
export const schedulePresetsQuery = (org: string) =>
  queryOptions({
    queryKey: oncallKeys.presets(org),
    queryFn: async (): Promise<PresetDescriptor[]> =>
      (await oncallService.listSchedulePresets({ org_identifier: org })).data ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

/**
 * Who the team would page. Handovers move it with no write behind them, which
 * is why it takes the live tier rather than the config one its inputs sit on.
 */
export const whoIsOnCallQuery = (org: string, teamId: string, at?: number) =>
  queryOptions({
    queryKey: oncallKeys.whoIsOnCall(org, teamId, at),
    queryFn: async (): Promise<OnCallPosition[]> =>
      (await oncallService.whoIsOnCall({ org_identifier: org, team_id: teamId, at })).data ?? [],
    staleTime: LIVE_STALE_TIME,
  });

/** Carries each team's rotation, which handovers move, so it takes the live tier like `whoIsOnCallQuery`. */
export const teamContextQuery = (org: string, teamIds: string[], includeMine: boolean) =>
  queryOptions({
    queryKey: oncallKeys.teamContext(org, teamIds, includeMine),
    queryFn: async (): Promise<OnCallTeamContext[]> =>
      (
        await oncallService.teamContext({
          org_identifier: org,
          team_ids: teamIds,
          include_mine: includeMine,
        })
      ).data?.teams ?? [],
    staleTime: LIVE_STALE_TIME,
  });

/** Mixes the ladder (config) with `covered_now`, so it follows the live half. */
export const teamOverviewQuery = (org: string, teamId: string) =>
  queryOptions({
    queryKey: oncallKeys.teamOverview(org, teamId),
    queryFn: async (): Promise<TeamOverview | null> =>
      (await oncallService.teamOverview({ org_identifier: org, team_id: teamId })).data ?? null,
    staleTime: LIVE_STALE_TIME,
  });

/** A dry run of the ladder as it stands right now, so it cannot outlive a handover. */
export const escalationPreviewQuery = (org: string, teamId: string, priority?: number) =>
  queryOptions({
    queryKey: oncallKeys.escalationPreview(org, teamId, priority),
    queryFn: async () =>
      (await oncallService.escalationPreview({ org_identifier: org, team_id: teamId, priority }))
        .data ?? null,
    staleTime: LIVE_STALE_TIME,
  });

export const teamReachabilityQuery = (org: string, teamId: string) =>
  queryOptions({
    queryKey: oncallKeys.teamReachability(org, teamId),
    queryFn: async () =>
      (await oncallService.teamReachability({ org_identifier: org, team_id: teamId })).data ?? null,
    staleTime: MEDIUM_STALE_TIME,
  });

export const teamConfigRisksQuery = (org: string, teamId: string) =>
  queryOptions({
    queryKey: oncallKeys.teamRisks(org, teamId),
    queryFn: async () =>
      (await oncallService.teamConfigRisks({ org_identifier: org, team_id: teamId })).data ?? null,
    staleTime: MEDIUM_STALE_TIME,
  });

export const teamLoadQuery = (org: string, teamId: string) =>
  queryOptions({
    queryKey: oncallKeys.teamLoad(org, teamId),
    queryFn: async (): Promise<TeamLoad | null> =>
      (await oncallService.teamLoad({ org_identifier: org, team_id: teamId })).data ?? null,
    staleTime: MEDIUM_STALE_TIME,
  });

/**
 * The calendar's resolved lanes. The key buckets the window because the callers
 * anchor it on `Date.now()`; the request still carries their exact bounds.
 */
export const resolvedScheduleQuery = (
  org: string,
  teamId: string,
  from: number,
  to: number,
  rotationId?: string,
) =>
  queryOptions({
    queryKey: oncallKeys.resolvedSchedule(org, teamId, from, to, rotationId),
    // Readers ask where the holder changes; the server also cuts where the roster under a cover does.
    queryFn: async (): Promise<ResolvedSegment[]> =>
      holderStretches(
        (
          await oncallService.resolvedSchedule({
            org_identifier: org,
            team_id: teamId,
            from,
            to,
            rotation_id: rotationId,
          })
        ).data ?? [],
      ),
    staleTime: MEDIUM_STALE_TIME,
  });

/** The drawer's preview of an unsaved rotation, resolved by the server exactly as the calendar will be. */
export const resolvedSchedulePreviewQuery = (
  org: string,
  teamId: string,
  rotation: Rotation,
  from: number,
  to: number,
) =>
  queryOptions({
    queryKey: oncallKeys.resolvedSchedulePreview(org, teamId, from, to, rotation),
    queryFn: async (): Promise<ResolvedSegment[]> =>
      (
        await oncallService.previewResolvedSchedule({
          org_identifier: org,
          team_id: teamId,
          rotation,
          from,
          to,
        })
      ).data ?? [],
    staleTime: MEDIUM_STALE_TIME,
  });

export const teamOverridesQuery = (org: string, teamId: string, from?: number, to?: number) =>
  queryOptions({
    queryKey: oncallKeys.overrides(org, teamId, from, to),
    queryFn: async (): Promise<Override[]> =>
      (await oncallService.listOverrides({ org_identifier: org, team_id: teamId, from, to }))
        .data ?? [],
    staleTime: MEDIUM_STALE_TIME,
  });

/** Which signals a team catches. Config, so it only moves when somebody writes a rule. */
export const ownershipRulesQuery = (org: string, teamId?: string) =>
  queryOptions({
    queryKey: oncallKeys.ownershipRules(org, teamId),
    queryFn: async (): Promise<OwnershipRule[]> =>
      (await oncallService.listOwnershipRules({ org_identifier: org, team_id: teamId })).data ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

/** Pages raised. Live: a new one can land with nothing on this client behind it. */
export const responsesQuery = (org: string, filters: ResponseFilters = {}) =>
  queryOptions({
    queryKey: oncallKeys.responses(org, filters),
    queryFn: async (): Promise<OnCallResponse[]> =>
      (await oncallService.listResponses({ org_identifier: org, ...filters })).data ?? [],
    staleTime: LIVE_STALE_TIME,
  });

/**
 * The whole list, walked page by page inside ONE entry.
 *
 * The cap verdict rides in the returned value rather than being written to a
 * ref mid-walk: on a cache hit the loop does not run, and a `truncated` banner
 * set as a side effect would then describe the walk before last.
 *
 * The key carries the filters and never the offset — the pages are one answer,
 * not several.
 */
export const pagedResponsesQuery = (
  org: string,
  filters: Omit<ResponseFilters, "limit" | "offset"> = {},
  maxPages = 3,
) =>
  queryOptions({
    queryKey: oncallKeys.pagedResponses(org, filters),
    queryFn: async (): Promise<{ rows: OnCallResponse[]; truncated: boolean }> => {
      const rows: OnCallResponse[] = [];
      for (let page = 0; page < maxPages; page++) {
        const batch =
          (
            await oncallService.listResponses({
              org_identifier: org,
              ...filters,
              limit: RESPONSE_PAGE_LIMIT,
              offset: page * RESPONSE_PAGE_LIMIT,
            })
          ).data ?? [];
        rows.push(...batch);
        // A short page is the end of the list, whatever the cap allows.
        if (batch.length < RESPONSE_PAGE_LIMIT) return { rows, truncated: false };
      }
      return { rows, truncated: true };
    },
    staleTime: LIVE_STALE_TIME,
  });

/** One page with its timeline. Live: it moves under the reader as the ladder runs. */
export const responseQuery = (org: string, responseId: string) =>
  queryOptions({
    queryKey: oncallKeys.response(org, responseId),
    queryFn: async () =>
      (await oncallService.getResponse({ org_identifier: org, response_id: responseId })).data ??
      null,
    staleTime: LIVE_STALE_TIME,
  });

/** Carries a countdown the client watches expire — see the force at the caller. */
export const responseProgressQuery = (org: string, responseId: string) =>
  queryOptions({
    queryKey: oncallKeys.responseProgress(org, responseId),
    queryFn: async (): Promise<EscalationProgress | null> =>
      (await oncallService.escalationProgress({ org_identifier: org, response_id: responseId }))
        .data ?? null,
    staleTime: LIVE_STALE_TIME,
  });

/** The batch form of `responseProgressQuery`, for a list of open pages. */
export const responsesProgressQuery = (org: string, responseIds: string[]) =>
  queryOptions({
    queryKey: oncallKeys.responsesProgress(org, responseIds),
    queryFn: async (): Promise<EscalationProgressEntry[]> =>
      (
        await oncallService.escalationProgressBatch({
          org_identifier: org,
          response_ids: responseIds,
        })
      ).data?.progress ?? [],
    staleTime: LIVE_STALE_TIME,
  });

/** How this signal ended the last times it fired — history, so it cannot change under us. */
export const responsePriorCausesQuery = (org: string, responseId: string) =>
  queryOptions({
    queryKey: oncallKeys.responsePriorCauses(org, responseId),
    queryFn: async (): Promise<CauseGroup[]> =>
      (await oncallService.priorCauses({ org_identifier: org, response_id: responseId })).data ??
      [],
    staleTime: NORMAL_STALE_TIME,
  });

/** Lands minutes after the page opens; a 404 until then is thrown, so it is never cached as absent. */
export const responseReportQuery = (org: string, responseId: string) =>
  queryOptions({
    queryKey: oncallKeys.responseReport(org, responseId),
    queryFn: async (): Promise<OnCallResponseReport | null> =>
      (await oncallService.responseReport({ org_identifier: org, response_id: responseId })).data ??
      null,
    staleTime: LIVE_STALE_TIME,
  });

export const responseHistoryQuery = (org: string, responseId: string, limit?: number) =>
  queryOptions({
    queryKey: oncallKeys.responseHistory(org, responseId, limit),
    queryFn: async (): Promise<OnCallResponse[]> =>
      (await oncallService.responseHistory({ org_identifier: org, response_id: responseId, limit }))
        .data ?? [],
    // Live: an earlier firing can still be open and be acknowledged from another tab, Slack or a phone.
    staleTime: LIVE_STALE_TIME,
  });

/** Receipts land after the page does, so this can be stale the moment it is read. */
export const responseDeliveriesQuery = (
  org: string,
  responseId: string,
  limit?: number,
  offset?: number,
) =>
  queryOptions({
    queryKey: oncallKeys.responseDeliveries(org, responseId, limit, offset),
    queryFn: async () =>
      (
        await oncallService.listDeliveries({
          org_identifier: org,
          response_id: responseId,
          limit,
          offset,
        })
      ).data ?? null,
    staleTime: LIVE_STALE_TIME,
  });

/** The incident drawer's question: what did this incident page, and to whom. */
export const responsesForIncidentQuery = (org: string, incidentId: string) =>
  queryOptions({
    queryKey: oncallKeys.responsesForIncident(org, incidentId),
    queryFn: async (): Promise<OnCallResponse[]> =>
      (
        await oncallService.listResponsesForIncident({
          org_identifier: org,
          incident_id: incidentId,
        })
      ).data ?? [],
    staleTime: LIVE_STALE_TIME,
  });

/**
 * Whether anybody holds the pager right now — no write moves it, the clock does.
 *
 * Takes no `at` or `limit`: the key could not tell two of those apart, so a
 * second caller would be served the first's answer. The save-time guards that
 * do pass a limit read the endpoint directly, as they did before.
 */
export const coverageGapsQuery = (org: string) =>
  queryOptions({
    queryKey: oncallKeys.coverageGaps(org),
    queryFn: async (): Promise<CoverageGaps | null> =>
      (await oncallService.coverageGaps({ org_identifier: org })).data ?? null,
    staleTime: LIVE_STALE_TIME,
  });

/** Counts accrue from traffic, not from writes, so it sits between the two tiers. */
export const ownershipStatsQuery = (org: string, teamId?: string, days?: number) =>
  queryOptions({
    queryKey: oncallKeys.ownershipStats(org, teamId, days),
    queryFn: async (): Promise<OwnershipStats | null> =>
      (await oncallService.ownershipStats({ org_identifier: org, team_id: teamId, days })).data ??
      null,
    staleTime: MEDIUM_STALE_TIME,
  });

export const unroutedSignalsQuery = (org: string, filters: UnroutedFilters = {}) =>
  queryOptions({
    queryKey: oncallKeys.unrouted(org, filters),
    queryFn: async () =>
      (await oncallService.unroutedSignals({ org_identifier: org, ...filters })).data ?? null,
    staleTime: LIVE_STALE_TIME,
  });

/** The signed-in reader's own shifts. */
export const myOnCallQuery = (org: string) =>
  queryOptions({
    queryKey: oncallKeys.myOnCall(org),
    queryFn: async (): Promise<MyOnCall | null> =>
      (await oncallService.myOnCall({ org_identifier: org })).data ?? null,
    staleTime: LIVE_STALE_TIME,
  });

/** Drives the unread badge, so it must not outlive a page arriving. */
export const myDeliveriesQuery = (org: string, filters: MyDeliveriesFilters = {}) =>
  queryOptions({
    queryKey: oncallKeys.myDeliveries(org, filters),
    queryFn: async (): Promise<MyDeliveries | null> =>
      (await oncallService.myDeliveries({ org_identifier: org, ...filters })).data ?? null,
    staleTime: LIVE_STALE_TIME,
  });

/** The caller's own phone; live, as provider presence and other orgs' verification move it with no write here. */
export const contactQuery = (org: string, userEmail: string) =>
  queryOptions({
    queryKey: oncallKeys.contact(org, userEmail),
    queryFn: async (): Promise<Contact | null> =>
      (await oncallService.getContact({ org_identifier: org, user_email: userEmail })).data ?? null,
    staleTime: LIVE_STALE_TIME,
  });

/** How often the add-a-phone dialog asks whether the phone has claimed or picked up its code. */
export const PAIRING_POLL_MS = 2_000;

/** One pairing code's state; polled until the server says it ended (approved, expired, burned). */
export const pairingStatusQuery = (org: string, codeId: string) =>
  queryOptions({
    queryKey: oncallKeys.pairing(org, codeId),
    queryFn: async (): Promise<PairingStatus> =>
      (await oncallService.getPairing({ org_identifier: org, code_id: codeId })).data,
    staleTime: LIVE_STALE_TIME,
    refetchInterval: (query) => (pairingPolls(query.state.data?.status) ? PAIRING_POLL_MS : false),
  });

/** The org's phone provider; a settings read, and a 403 here is an answer the page shows. */
export const telephonyQuery = (org: string) =>
  queryOptions({
    queryKey: oncallKeys.telephony(org),
    queryFn: async (): Promise<TelephonyView | null> =>
      (await oncallService.getTelephony({ org_identifier: org })).data ?? null,
    staleTime: NORMAL_STALE_TIME,
  });

/** A live Twilio check, so it is stale at once and re-asked each time the page opens. */
export const telephonyStatusQuery = (org: string) =>
  queryOptions({
    queryKey: oncallKeys.telephonyStatus(org),
    queryFn: async (): Promise<TelephonyStatus> =>
      (await oncallService.getTelephonyStatus({ org_identifier: org })).data,
    staleTime: 0,
  });

export const unavailabilityQuery = (org: string, userEmail?: string, from?: number, to?: number) =>
  queryOptions({
    queryKey: oncallKeys.unavailability(org, userEmail, from, to),
    queryFn: async (): Promise<Unavailability[]> =>
      (
        await oncallService.listUnavailability({
          org_identifier: org,
          user_email: userEmail,
          from,
          to,
        })
      ).data ?? [],
    staleTime: MEDIUM_STALE_TIME,
  });

/** Org-wide page counts over a window; times are µs and the key buckets them to the minute. */
export const deliveryAnalyticsQuery = (org: string, from: number, to: number) =>
  queryOptions({
    queryKey: oncallKeys.analyticsDeliveries(org, from, to),
    queryFn: async () =>
      (await oncallService.analyticsDeliveries({ org_identifier: org, from, to })).data,
    staleTime: LIVE_STALE_TIME,
  });

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * Everything one team owns — roster, schedule, policy, and every view derived
 * from them — sits under `oncallKeys.team(org, id)`, so a team-shaped write
 * drops that one prefix instead of naming each read it moved. The org-wide
 * coverage answer and the caller's own page sit outside it and are named.
 */
const teamWriteScopes = (org: string, teamId: string) => [
  oncallKeys.team(org, teamId),
  oncallKeys.teamContextAll(org),
  oncallKeys.coverageGaps(org),
  oncallKeys.myAll(org),
];

// Alert forms read `incidents_page_oncall` from the store's copy of the org config, which a team write changes.
const reloadOrgConfig = (org: string) =>
  queryClient
    .fetchQuery(configFullQuery(org))
    .then((data) => {
      if (store.state.selectedOrganization?.identifier === org) store.dispatch("setConfig", data);
    })
    .catch(() => undefined);

/** Reads the org's teams and config afresh, for a page waiting on a team set up in another tab. */
export const recheckOncallReach = async (org: string) => {
  await queryClient.invalidateQueries({ queryKey: oncallKeys.teamsAll(org) });
  return queryClient.fetchQuery({ ...configFullQuery(org), staleTime: 0 });
};

export const createTeamMutation = (org: string) =>
  mutationOptions({
    mutationFn: (data: {
      name: string;
      timezone: string;
      description?: string | null;
      members: string[];
    }) => oncallService.createTeam({ org_identifier: org, data }),
    // A new team starts unstaffed, so it is part of the coverage answer at once; the first one lets incidents page.
    meta: {
      invalidates: [
        oncallKeys.teamsAll(org),
        oncallKeys.coverageGaps(org),
        oncallKeys.myAll(org),
        configKeys.full(org),
      ],
      silentError: true,
    },
    onSuccess: () => reloadOrgConfig(org),
  });

/** The timezone moves every resolved shift, and the name is echoed by the coverage, my-on-call and routing-config answers. */
export const updateTeamMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: (data: { name?: string; timezone?: string; description?: string | null }) =>
      oncallService.updateTeam({ org_identifier: org, team_id: teamId, data }),
    meta: {
      invalidates: [
        oncallKeys.teamsAll(org),
        oncallKeys.coverageGaps(org),
        oncallKeys.myAll(org),
        oncallKeys.routingConfig(org),
      ],
      silentError: true,
    },
  });

/** The team leaves every scope it appeared in, including another team's routing fallback. */
export const deleteTeamMutation = (org: string) =>
  mutationOptions({
    mutationFn: (teamId: string) =>
      oncallService.deleteTeam({ org_identifier: org, team_id: teamId }),
    meta: { invalidates: [oncallKeys.all(org), configKeys.full(org)], silentError: true },
    onSuccess: () => reloadOrgConfig(org),
  });

export const addTeamMembersMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: (userEmails: string[]) =>
      oncallService.addMembers({
        org_identifier: org,
        team_id: teamId,
        data: { user_emails: userEmails },
      }),
    meta: { invalidates: teamWriteScopes(org, teamId), silentError: true },
  });

/** Removing the last reachable member can silence a rung, so the ladder drops with the roster. */
export const removeTeamMemberMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: (userEmail: string) =>
      oncallService.removeMember({ org_identifier: org, team_id: teamId, user_email: userEmail }),
    // The teams list too: removing the last member deletes the team.
    meta: {
      invalidates: [...teamWriteScopes(org, teamId), oncallKeys.teamsAll(org)],
      silentError: true,
    },
  });

/// Every client schedule write is a human's, so none of it is the untouched default; one place, so no caller can forget.
export const setTeamScheduleMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: (data: { timezone: string; rotations: Rotation[] }) =>
      oncallService.setSchedule({
        org_identifier: org,
        team_id: teamId,
        data: {
          ...data,
          rotations: data.rotations.map((rotation) => ({ ...rotation, source: undefined })),
        },
      }),
    meta: { invalidates: teamWriteScopes(org, teamId), silentError: true },
  });

/** A full replace of the team's rotations — the same blast radius as `setSchedule`. */
export const applySchedulePresetMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: (data: Record<string, unknown> & { preset: string }) =>
      oncallService.applySchedulePreset({ org_identifier: org, team_id: teamId, data }),
    meta: { invalidates: teamWriteScopes(org, teamId), silentError: true },
  });

export const setTeamPolicyMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: (data: Parameters<typeof oncallService.setPolicy>[0]["data"]) =>
      oncallService.setPolicy({ org_identifier: org, team_id: teamId, data }),
    // Rungs feed the overview, the dry run and the risk list; coverage is unmoved.
    meta: {
      invalidates: [oncallKeys.team(org, teamId), oncallKeys.teamContextAll(org)],
      silentError: true,
    },
  });

export const setTeamChannelMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: (data: SetTeamChannelBody) =>
      oncallService.setTeamChannel({ org_identifier: org, team_id: teamId, data }),
    meta: {
      invalidates: [oncallKeys.team(org, teamId), oncallKeys.teamContextAll(org)],
      silentError: true,
    },
  });

/** RO-6: posts one plain message and writes no row, so it expires nothing. */
export const testTeamSlackChannelMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: () => oncallService.testTeamSlackChannel({ org_identifier: org, team_id: teamId }),
    meta: { silentError: true },
  });

export const createOverrideMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: (data: Parameters<typeof oncallService.createOverride>[0]["data"]) =>
      oncallService.createOverride({ org_identifier: org, team_id: teamId, data }),
    meta: { invalidates: teamWriteScopes(org, teamId), silentError: true },
  });

export const deleteOverrideMutation = (org: string, teamId: string) =>
  mutationOptions({
    mutationFn: (overrideId: string) =>
      oncallService.deleteOverride({
        org_identifier: org,
        team_id: teamId,
        override_id: overrideId,
      }),
    meta: { invalidates: teamWriteScopes(org, teamId), silentError: true },
  });

/** Org-scoped: an absence belongs to the person, so it moves every team they staff. */
export const createUnavailabilityMutation = (org: string) =>
  mutationOptions({
    mutationFn: (data: {
      user_email?: string;
      start_at: number;
      end_at: number;
      reason?: string;
    }) => oncallService.createUnavailability({ org_identifier: org, data }),
    meta: {
      invalidates: [
        oncallKeys.unavailabilityAll(org),
        oncallKeys.teamsAll(org),
        oncallKeys.coverageGaps(org),
        oncallKeys.myAll(org),
      ],
      silentError: true,
    },
  });

export const deleteUnavailabilityMutation = (org: string) =>
  mutationOptions({
    mutationFn: (unavailabilityId: string) =>
      oncallService.deleteUnavailability({
        org_identifier: org,
        unavailability_id: unavailabilityId,
      }),
    meta: {
      invalidates: [
        oncallKeys.unavailabilityAll(org),
        oncallKeys.teamsAll(org),
        oncallKeys.coverageGaps(org),
        oncallKeys.myAll(org),
      ],
      silentError: true,
    },
  });

/**
 * A page moves for the reader's own list as well as the team's, so every row
 * action drops both scopes. The id rides in the variables because one list
 * writes to many rows, and `meta` is static — which is also why the note lands
 * on the whole scope rather than the one response: everything under it is on
 * the live tier, so the extra read is the one already on screen.
 */
const responseWriteScopes = (org: string) => [oncallKeys.responsesAll(org), oncallKeys.myAll(org)];

/** Handing over or closing changes a team's own counters, so those drop too. */
const responseAndTeamScopes = (org: string) => [
  oncallKeys.responsesAll(org),
  oncallKeys.myAll(org),
  oncallKeys.teamsAll(org),
];

export const acknowledgeResponseMutation = (org: string) =>
  mutationOptions({
    mutationFn: (responseId: string) =>
      oncallService.acknowledgeResponse({ org_identifier: org, response_id: responseId }),
    meta: { invalidates: oneAckScopes(org), silentError: true },
  });

export const takeOverResponseMutation = (org: string) =>
  mutationOptions({
    mutationFn: (responseId: string) =>
      oncallService.acknowledgeResponse({
        org_identifier: org,
        response_id: responseId,
        take_over: true,
      }),
    meta: { invalidates: oneAckScopes(org), silentError: true },
  });

export const unacknowledgeResponseMutation = (org: string) =>
  mutationOptions({
    mutationFn: (responseId: string) =>
      oncallService.unacknowledgeResponse({ org_identifier: org, response_id: responseId }),
    meta: { invalidates: oneAckScopes(org), silentError: true },
  });

/** The ladder resumes on its own when the snooze lapses — see the live tier on the reads. */
export const snoozeResponseMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ responseId, minutes }: { responseId: string; minutes: number }) =>
      oncallService.snoozeResponse({
        org_identifier: org,
        response_id: responseId,
        minutes,
      }),
    meta: { invalidates: responseWriteScopes(org), silentError: true },
  });

export const unsnoozeResponseMutation = (org: string) =>
  mutationOptions({
    mutationFn: (responseId: string) =>
      oncallService.unsnoozeResponse({ org_identifier: org, response_id: responseId }),
    meta: { invalidates: responseWriteScopes(org), silentError: true },
  });

export const resolveResponseMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({
      responseId,
      cause,
      causeNote,
    }: {
      responseId: string;
      cause?: Parameters<typeof oncallService.resolveResponse>[0]["cause"];
      causeNote?: string;
    }) =>
      oncallService.resolveResponse({
        org_identifier: org,
        response_id: responseId,
        cause,
        cause_note: causeNote,
      }),
    meta: { invalidates: responseAndTeamScopes(org), silentError: true },
  });

export const handoffResponseMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({
      responseId,
      to,
      toTeamId,
      note,
    }: {
      responseId: string;
      to?: string;
      toTeamId?: string;
      note?: string;
    }) =>
      oncallService.handoffResponse({
        org_identifier: org,
        response_id: responseId,
        to,
        to_team_id: toTeamId,
        note,
      }),
    meta: { invalidates: responseAndTeamScopes(org), silentError: true },
  });

export const escalateNowMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ responseId, note }: { responseId: string; note?: string }) =>
      oncallService.escalateNow({ org_identifier: org, response_id: responseId, note }),
    meta: { invalidates: responseWriteScopes(org), silentError: true },
  });

export const addResponseNoteMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ responseId, body }: { responseId: string; body: string }) =>
      oncallService.addNote({ org_identifier: org, response_id: responseId, body }),
    meta: { invalidates: [oncallKeys.responsesAll(org)], silentError: true },
  });

/** It closes the OWNER's record as well — a different id, so the scope is the only honest drop. */
export const confirmRecoveryMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ responseId, note }: { responseId: string; note?: string }) =>
      oncallService.confirmRecovery({
        org_identifier: org,
        response_id: responseId,
        data: note ? { note } : undefined,
      }),
    meta: { invalidates: responseWriteScopes(org), silentError: true },
  });

/** Creates an incident, so the incident list is part of what this write moved. */
export const promoteResponseMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({
      responseId,
      data,
    }: {
      responseId: string;
      data?: Parameters<typeof oncallService.promoteResponse>[0]["data"];
    }) => oncallService.promoteResponse({ org_identifier: org, response_id: responseId, data }),
    meta: {
      invalidates: [...responseWriteScopes(org), incidentKeys.all(org)],
      silentError: true,
    },
  });

/**
 * Creating a team is two calls, and the id only exists after the first, so
 * the schedule write carries it in the variables instead of binding it at
 * setup. The new team has nothing cached under its own prefix yet, which is
 * why dropping the teams scope is enough.
 */
const newTeamScopes = (org: string) => [
  oncallKeys.teamsAll(org),
  oncallKeys.coverageGaps(org),
  oncallKeys.myAll(org),
];

export const staffNewTeamScheduleMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({
      teamId,
      data,
    }: {
      teamId: string;
      data: { timezone: string; rotations: Rotation[] };
    }) => oncallService.setSchedule({ org_identifier: org, team_id: teamId, data }),
    meta: { invalidates: newTeamScopes(org), silentError: true },
  });

/**
 * A real page to a real phone. Nothing on screen changes at success — the
 * delivery rows land afterwards — so the caller re-reads them on the next open.
 */
export const testPageMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ teamId, priority }: { teamId: string; priority?: number }) =>
      oncallService.testPage({ org_identifier: org, team_id: teamId, priority }),
    meta: { invalidates: [oncallKeys.myAll(org)], silentError: true },
  });

/**
 * A rule decides where a signal lands, so writing one moves the unrouted queue
 * as well as the rules themselves — today's delete paths never re-read that
 * queue, and dropping the scope is what fixes it.
 */
// Every team, not one: a rule's "never matched" finding sits in its team's risk list, and an update can move a rule between teams.
const ownershipWriteScopes = (org: string) => [
  oncallKeys.ownershipRulesAll(org),
  oncallKeys.unroutedAll(org),
  oncallKeys.teamsAll(org),
];

export const createOwnershipRuleMutation = (org: string) =>
  mutationOptions({
    mutationFn: (data: { team_id: string; dimensions: Record<string, string> }) =>
      oncallService.createOwnershipRule({ org_identifier: org, data }),
    meta: { invalidates: ownershipWriteScopes(org), silentError: true },
  });

export const updateOwnershipRuleMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({
      ruleId,
      data,
    }: {
      ruleId: string;
      data: { team_id: string; dimensions: Record<string, string> };
    }) => oncallService.updateOwnershipRule({ org_identifier: org, rule_id: ruleId, data }),
    meta: { invalidates: ownershipWriteScopes(org), silentError: true },
  });

export const deleteOwnershipRuleMutation = (org: string) =>
  mutationOptions({
    mutationFn: (ruleId: string) =>
      oncallService.deleteOwnershipRule({ org_identifier: org, rule_id: ruleId }),
    meta: { invalidates: ownershipWriteScopes(org), silentError: true },
  });

export const dismissUnroutedSignalMutation = (org: string) =>
  mutationOptions({
    mutationFn: (signalId: string) =>
      oncallService.dismissUnroutedSignal({ org_identifier: org, signal_id: signalId }),
    meta: { invalidates: [oncallKeys.unroutedAll(org)], silentError: true },
  });

/** The unread count rides on the write's own response — the caller keeps reading it from there. */
export const markDeliveriesReadMutation = (org: string) =>
  mutationOptions({
    mutationFn: (data: { event_ids?: string[]; all?: boolean; read?: boolean }) =>
      oncallService.markDeliveriesRead({ org_identifier: org, data }),
    meta: { invalidates: [oncallKeys.myAll(org)], silentError: true },
  });

/** Nominating a catch-all re-shapes which signals land unrouted, and every team's risk list. */
export const setRoutingConfigMutation = (org: string) =>
  mutationOptions({
    mutationFn: (defaultTeamId: string | null) =>
      oncallService.setRoutingConfig({
        org_identifier: org,
        data: { default_team_id: defaultTeamId },
      }),
    meta: {
      invalidates: [
        oncallKeys.routingConfig(org),
        oncallKeys.teamsAll(org),
        oncallKeys.unroutedAll(org),
      ],
      silentError: true,
    },
  });

/** Reachability keys sit under each team id, so only the teams scope reaches all of them. */
const phoneWriteScopes = (org: string, userEmail: string) => [
  oncallKeys.contact(org, userEmail),
  oncallKeys.teamsAll(org),
];

/** A changed number comes back unverified, so the card and every team's reachability re-read. */
export const setContactMutation = (org: string, userEmail: string) =>
  mutationOptions({
    mutationFn: (phone: string) =>
      oncallService.setContact({ org_identifier: org, user_email: userEmail, data: { phone } }),
    meta: { invalidates: phoneWriteScopes(org, userEmail), silentError: true },
  });

export const myDevicesQuery = (org: string) =>
  queryOptions({
    queryKey: oncallKeys.myDevices(org),
    queryFn: async (): Promise<DeviceView[]> =>
      (await oncallService.listMyDevices({ org_identifier: org })).data?.devices ?? [],
    staleTime: MEDIUM_STALE_TIME,
  });

export const memberDevicesQuery = (org: string, userEmail: string) =>
  queryOptions({
    queryKey: oncallKeys.memberDevices(org, userEmail),
    queryFn: async (): Promise<DeviceView[]> =>
      (await oncallService.listMemberDevices({ org_identifier: org, user_email: userEmail })).data
        ?.devices ?? [],
    staleTime: MEDIUM_STALE_TIME,
  });

/** A removed phone also leaves every team's reachability. */
export const deleteMyDeviceMutation = (org: string) =>
  mutationOptions({
    mutationFn: (installId: string) =>
      oncallService.deleteMyDevice({ org_identifier: org, install_id: installId }),
    meta: { invalidates: [oncallKeys.myDevices(org), oncallKeys.teamsAll(org)], silentError: true },
  });

/** A test changes nothing stored until the phone confirms it, so it invalidates nothing. */
export const testMyDeviceMutation = (org: string) =>
  mutationOptions({
    mutationFn: (installId: string) =>
      oncallService.testMyDevice({ org_identifier: org, install_id: installId }),
    meta: { silentError: true },
  });

export const deleteMemberDeviceMutation = (org: string, userEmail: string) =>
  mutationOptions({
    mutationFn: (installId: string) =>
      oncallService.deleteMemberDevice({
        org_identifier: org,
        user_email: userEmail,
        install_id: installId,
      }),
    meta: {
      invalidates: [oncallKeys.memberDevices(org, userEmail), oncallKeys.teamsAll(org)],
      silentError: true,
    },
  });

/** A new code reads nothing already cached, so it invalidates nothing. */
export const createPairingMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (): Promise<PairingCreated> =>
      (await oncallService.createPairing({ org_identifier: org })).data,
    meta: { silentError: true },
  });

export const approvePairingMutation = (org: string, codeId: string) =>
  mutationOptions({
    mutationFn: (matchNumber: number) =>
      oncallService.approvePairing({
        org_identifier: org,
        code_id: codeId,
        match_number: matchNumber,
      }),
    meta: { invalidates: [oncallKeys.pairing(org, codeId)], silentError: true },
  });

export const sendCodeMutation = (org: string, userEmail: string) =>
  mutationOptions({
    mutationFn: () => oncallService.sendContactCode({ org_identifier: org, user_email: userEmail }),
    meta: { invalidates: [oncallKeys.contact(org, userEmail)], silentError: true },
  });

export const confirmCodeMutation = (org: string, userEmail: string) =>
  mutationOptions({
    mutationFn: (code: string) =>
      oncallService.confirmContactCode({ org_identifier: org, user_email: userEmail, code }),
    meta: { invalidates: phoneWriteScopes(org, userEmail), silentError: true },
  });

/** Every contact's `phone_provider_available` and every team's reachability ride on the provider. */
const telephonyWriteScopes = (org: string) => [
  oncallKeys.telephony(org),
  oncallKeys.contactsAll(org),
  oncallKeys.teamsAll(org),
];

export const saveTelephonyMutation = (org: string) =>
  mutationOptions({
    mutationFn: (data: PutTelephonyBody) =>
      oncallService.putTelephony({ org_identifier: org, data }),
    // The variables hold the plaintext token, so the cache drops them once the dialog unmounts.
    gcTime: 0,
    meta: { invalidates: telephonyWriteScopes(org), silentError: true },
  });

export const deleteTelephonyMutation = (org: string) =>
  mutationOptions({
    mutationFn: () => oncallService.deleteTelephony({ org_identifier: org }),
    meta: { invalidates: telephonyWriteScopes(org), silentError: true },
  });
