import { mutationOptions, queryOptions } from "@tanstack/vue-query";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import type { StatusPageState } from "@/ts/interfaces/incidentFieldsSurface";
import { incidentKeys } from "./incidents.querykeys";
import incidentStatusPage, {
  type StakeholderAudience,
  type StakeholderSendInput,
  type StatusPageAction,
} from "./incidentStatusPage";
import statusPages from "./status_pages";

export const incidentStatusPageQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.statusPage(org, id),
    queryFn: async ({ signal }) => (await incidentStatusPage.get(org, id, signal)).data,
    staleTime: LIVE_STALE_TIME,
    refetchInterval: (query) => (query.state.data?.configured ? LIVE_STALE_TIME : false),
    retry: false,
  });

export const incidentStatusPagePreviewQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.statusPagePreview(org, id),
    queryFn: async ({ signal }) => (await incidentStatusPage.preview(org, id, signal)).data,
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

export const incidentStatusPageDetailsQuery = (org: string, pageId: string) =>
  queryOptions({
    queryKey: incidentKeys.statusPageDetails(org, pageId),
    queryFn: async ({ signal }) =>
      (await statusPages.get(org, pageId, { signal, skipAccessToast: true })).data,
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

export const writeIncidentStatusPageMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: (action: StatusPageAction) => incidentStatusPage.write(org, id, action),
    meta: { invalidates: [incidentKeys.all(org)], silentError: true, awaitInvalidation: true },
  });

export const stakeholderDraftQuery = (org: string, id: string, audience: StakeholderAudience) =>
  queryOptions({
    queryKey: incidentKeys.stakeholderDraft(org, id, audience),
    queryFn: async ({ signal }) => {
      const { data } = await incidentStatusPage.draft(org, id, audience, signal);
      return { audience, text: data.text };
    },
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

export const sendStakeholderUpdateMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: (input: StakeholderSendInput) => incidentStatusPage.send(org, id, input),
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });

export function canUpdateStatusPage(state?: StatusPageState) {
  return (
    !state?.page_removed && (state?.post?.state === "active" || state?.post?.state === "verifying")
  );
}
