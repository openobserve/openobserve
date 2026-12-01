import type {
  NoticeAdminView,
  StatusPagePreview,
  StatusPagePublishInput,
  StatusPageState,
  StatusPost,
} from "@/ts/interfaces/incidentFieldsSurface";
import http from "./http";
import analytics from "./product_analytics";

const incidentPath = (org: string, id: string) =>
  `/api/v2/${org}/alerts/incidents/${encodeURIComponent(id)}`;

export type StakeholderAudience = "team" | "leadership";

export interface StakeholderSendInput {
  audience: StakeholderAudience;
  text: string;
  also_status_page?: boolean;
}

export type StatusPageAction =
  | { kind: "publish"; body: StatusPagePublishInput }
  | { kind: "updates"; body: { body: string } }
  | { kind: "resolve"; body: { reason: string } }
  | { kind: "relink"; body: { confirm: true } };

const incidentStatusPage = {
  get: (org: string, id: string, signal?: AbortSignal) =>
    http().get<StatusPageState>(`${incidentPath(org, id)}/status_page`, {
      signal,
      silentForbidden: true,
    }),
  preview: (org: string, id: string, signal?: AbortSignal) =>
    http().get<StatusPagePreview>(`${incidentPath(org, id)}/status_page/preview`, {
      signal,
      skipAccessToast: true,
    }),
  async write(org: string, id: string, action: StatusPageAction) {
    const path = `${incidentPath(org, id)}/status_page`;
    const options = { skipAccessToast: true };
    if (action.kind === "publish") {
      const response = await http().post<{ post: StatusPost; notice: NoticeAdminView }>(
        path,
        action.body,
        options,
      );
      analytics.track("incident_status_page_published");
      return response.data;
    }
    const response = await http().post<StatusPageState>(
      `${path}/${action.kind}`,
      action.body,
      options,
    );
    const events = {
      updates: "incident_status_page_updated",
      resolve: "incident_status_page_resolved",
      relink: "incident_status_page_relinked",
    };
    analytics.track(events[action.kind]);
    return response.data;
  },
  draft: (org: string, id: string, audience: StakeholderAudience, signal?: AbortSignal) =>
    http().post<{ text: string }>(
      `${incidentPath(org, id)}/status_update/draft`,
      { audience },
      { signal, skipAccessToast: true },
    ),
  async send(org: string, id: string, input: StakeholderSendInput) {
    const response = await http().post<{ sent_at: number; destination_id: string }>(
      `${incidentPath(org, id)}/status_update/send`,
      input,
      { skipAccessToast: true },
    );
    analytics.track("incident_stakeholder_update_sent", { audience: input.audience });
    return response.data;
  },
};

export default incidentStatusPage;
