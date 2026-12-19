import type { AxiosRequestConfig } from "axios";
import http from "./http";
import analytics from "./product_analytics";

const pipelines = {
  getPipelines: (org_identifier: string, requestConfig?: AxiosRequestConfig) => {
    const url = `/api/${org_identifier}/pipelines`;
    return requestConfig ? http().get(url, requestConfig) : http().get(url);
  },

  getPipelineHistory: (org_identifier: string, params: Record<string, string>) => {
    const url = `/api/${org_identifier}/pipelines/history`;
    return http().get(url, { params });
  },

  getPipeline: ({ name, org_identifier }: { name: string; org_identifier: string }) => {
    const url = `/api/${org_identifier}/pipelines/${name}`;
    return http().get(url);
  },
  toggleState: (
    org_identifier: string,
    pipeline_id: string,
    enable: boolean,
    from_now: boolean,
  ) => {
    const url = `/api/${org_identifier}/pipelines/${pipeline_id}/enable?value=${enable}&from_now=${from_now}`;
    return http()
      .put(url)
      .then((res) => {
        analytics.track(enable ? "pipeline_resumed" : "pipeline_paused", { count: 1 });
        return res;
      });
  },
  bulkToggleState: (org_identifier: string, enable: boolean, data: any) => {
    const url = `/api/${org_identifier}/pipelines/bulk/enable?value=${enable}`;
    return http()
      .post(url, data)
      .then((res) => {
        const count = res.data?.successful?.length ?? 0;
        if (count > 0) analytics.track(enable ? "pipeline_resumed" : "pipeline_paused", { count });
        return res;
      });
  },

  deletePipeline: ({ pipeline_id, org_id }: { pipeline_id: string; org_id: string }) => {
    const url = `/api/${org_id}/pipelines/${pipeline_id}`;
    return http()
      .delete(url)
      .then((res) => {
        analytics.track("pipeline_deleted", { count: 1 });
        return res;
      });
  },

  bulkDelete: (org_identifier: string, data: any) => {
    const url = `/api/${org_identifier}/pipelines/bulk`;
    return http()
      .delete(url, { data })
      .then((res) => {
        const count = res.data?.successful?.length ?? 0;
        if (count > 0) analytics.track("pipeline_deleted", { count });
        return res;
      });
  },

  createPipeline: ({ data, org_identifier }: { data: object; org_identifier: string }) => {
    const url = `/api/${org_identifier}/pipelines`;
    return http({})
      .post(url, data)
      .then((res) => {
        analytics.track("pipeline_created");
        return res;
      });
  },

  updatePipeline: ({ org_identifier, data }: { org_identifier: string; data: any }) => {
    const url = `/api/${org_identifier}/pipelines`;
    return http()
      .put(url, data)
      .then((res) => {
        analytics.track("pipeline_updated");
        return res;
      });
  },
  getPipelineStreams: (org_identifier: string) => {
    const url = `/api/${org_identifier}/pipelines/streams`;
    return http().get(url);
  },
};

export default pipelines;
