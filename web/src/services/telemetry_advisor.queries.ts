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
import { MEDIUM_STALE_TIME, NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import telemetryAdvisor, {
  type AdvisorStreamType,
  type FieldParams,
  type FindingView,
  type FindingParams,
  type IgnoreBody,
  type ApplyBody,
  type FleetDiffBody,
  type FleetTargetsParams,
  type PreviewBody,
  type StreamParams,
  type TrackBody,
  type UpdateAdvisorConfig,
} from "./telemetry_advisor";
import { telemetryAdvisorKeys } from "./telemetry_advisor.querykeys";
import regexPatterns from "./regex_pattern";
import { regexPatternKeys } from "./regex_pattern.querykeys";
import streamService from "./stream";
import { streamKeys } from "./stream.querykeys";
import {
  configureRedaction,
  type OrgPattern,
  type RedactionRequest,
} from "@/components/telemetry_advisor/advisorRedaction";

export const advisorConfigQuery = (org: string) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.config(org),
    queryFn: async () => (await telemetryAdvisor.getConfig(org)).data,
    staleTime: NORMAL_STALE_TIME,
  });

export const advisorSummaryQuery = (org: string) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.summary(org),
    queryFn: async ({ signal }) => (await telemetryAdvisor.summary(org, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorFindingsQuery = (org: string, params: FindingParams) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.findings(org, { ...params }),
    queryFn: async ({ signal }) => (await telemetryAdvisor.findings(org, params, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

const FINDINGS_PAGE = 500;
export const MAX_FINDING_PAGES = 20;

/** Every open finding, paged at the server's cap; a stream's findings are grouped client-side. */
export const advisorAllFindingsQuery = (org: string) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.findings(org, { all: true }),
    queryFn: async ({ signal }) => {
      const items: FindingView[] = [];
      let total = 0;
      for (let page = 1; page <= MAX_FINDING_PAGES; page++) {
        const params = { sort: "volume", order: "desc", page, page_size: FINDINGS_PAGE } as const;
        const { data } = await telemetryAdvisor.findings(org, params, signal);
        items.push(...data.items);
        total = data.total;
        if (!data.items.length || items.length >= total) break;
      }
      return { items, total };
    },
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorStreamsQuery = (org: string, params: StreamParams) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.streams(org, { ...params }),
    queryFn: async ({ signal }) => (await telemetryAdvisor.streams(org, params, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorUsageQuery = (org: string, type: AdvisorStreamType, stream: string) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.usage(org, type, stream),
    queryFn: async ({ signal }) => (await telemetryAdvisor.usage(org, type, stream, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorFieldsQuery = (
  org: string,
  type: AdvisorStreamType,
  stream: string,
  params: FieldParams,
) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.fields(org, type, stream, { ...params }),
    queryFn: async ({ signal }) =>
      (await telemetryAdvisor.fields(org, type, stream, params, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorValueFieldsQuery = (org: string, type: AdvisorStreamType, stream: string) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.valueFields(org, type, stream),
    queryFn: async ({ signal }) =>
      (await telemetryAdvisor.valueFields(org, type, stream, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorPatternsQuery = (org: string, stream: string) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.patterns(org, stream),
    queryFn: async ({ signal }) => (await telemetryAdvisor.patterns(org, stream, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorLabelMergeQuery = (org: string, stream: string, labels: string[]) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.labelMerge(org, stream, labels),
    queryFn: async ({ signal }) =>
      (await telemetryAdvisor.labelMerge(org, stream, labels, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorIgnoresQuery = (org: string) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.ignores(org),
    queryFn: async ({ signal }) => (await telemetryAdvisor.ignores(org, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorRulesQuery = (org: string) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.rules(org),
    queryFn: async ({ signal }) => (await telemetryAdvisor.rules(org, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

/** A preview writes nothing, so it is a read keyed by the rule it previews. */
export const advisorRulePreviewQuery = (org: string, body: PreviewBody) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.rulePreview(org, { ...body }),
    queryFn: async ({ signal }) => (await telemetryAdvisor.previewRule(org, body, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const advisorFleetTargetsQuery = (org: string, params: FleetTargetsParams) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.fleetTargets(org, { ...params }),
    queryFn: async ({ signal }) => (await telemetryAdvisor.fleetTargets(org, params, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

/** A diff writes nothing, so it is a read keyed by the edit it shows. */
export const advisorFleetDiffQuery = (org: string, body: FleetDiffBody) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.fleetDiff(org, { ...body }),
    queryFn: async ({ signal }) => (await telemetryAdvisor.fleetDiff(org, body, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const applyRuleMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: ApplyBody) => (await telemetryAdvisor.applyRule(org, body)).data,
    meta: {
      invalidates: [telemetryAdvisorKeys.rules(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const advisorRuleEffectQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: telemetryAdvisorKeys.ruleEffect(org, id),
    queryFn: async ({ signal }) => (await telemetryAdvisor.ruleEffect(org, id, signal)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

export const trackRuleMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: TrackBody) => (await telemetryAdvisor.trackRule(org, body)).data,
    meta: {
      invalidates: [telemetryAdvisorKeys.rules(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const stopTrackingMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => (await telemetryAdvisor.stopTracking(org, id)).data,
    meta: {
      invalidates: [telemetryAdvisorKeys.rules(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const updateAdvisorConfigMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: UpdateAdvisorConfig) =>
      (await telemetryAdvisor.updateConfig(org, body)).data,
    meta: { invalidates: [telemetryAdvisorKeys.config(org)], silentError: true },
  });

export const requestAdvisorRunMutation = (org: string) =>
  mutationOptions({
    mutationFn: async () => (await telemetryAdvisor.requestRun(org)).data,
    meta: { silentError: true },
  });

export const ignoreFindingMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: IgnoreBody) => (await telemetryAdvisor.ignore(org, body)).data,
    meta: {
      invalidates: [telemetryAdvisorKeys.results(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const restoreFindingMutation = (org: string) =>
  mutationOptions({
    mutationFn: (id: string) => telemetryAdvisor.restore(org, id),
    meta: {
      invalidates: [telemetryAdvisorKeys.results(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

/** A sample lands minutes later, so the page polls the stream's reads rather than invalidating. */
export const analyseStreamMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ type, stream }: { type: AdvisorStreamType; stream: string }) =>
      telemetryAdvisor.analyse(org, type, stream),
    meta: { silentError: true },
  });

/** Creates the pattern when the org lacks it, then binds it to the field in stream settings. */
export const configureRedactionMutation = (org: string) =>
  mutationOptions({
    mutationFn: (req: RedactionRequest) =>
      configureRedaction(req, {
        listPatterns: async () =>
          ((await regexPatterns.list(org)).data?.patterns ?? []) as OrgPattern[],
        createPattern: async (name, regex) => {
          await regexPatterns.create(org, {
            name,
            pattern: regex,
            description: "Added by the Telemetry Advisor",
          });
        },
        addAssociation: async (stream, association) => {
          await streamService.updateSettings(org, stream, "logs", {
            pattern_associations: { add: [association], remove: [] },
          });
        },
      }),
    meta: {
      invalidates: [
        regexPatternKeys.all(org),
        streamKeys.all(org),
        telemetryAdvisorKeys.results(org),
      ],
      silentError: true,
    },
  });
