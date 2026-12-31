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

import http from "./http";
import analytics from "./product_analytics";
import { TestFunctionPayload } from "@/ts/interfaces/function";

const jstransform = {
  list: (
    page_num: number,
    page_size: number,
    sort_by: string,
    desc: boolean,
    name: string,
    org_identifier: string,
  ) => {
    return http().get(
      `/api/${org_identifier}/functions?page_num=${page_num}&page_size=${page_size}&sort_by=${sort_by}&desc=${desc}&name=${name}`,
    );
  },
  create: (org_identifier: string, data: any) => {
    return http()
      .post(`/api/${org_identifier}/functions`, data)
      .then((res) => {
        analytics.track("function_created");
        return res;
      });
  },
  getAssociatedPipelines: (org_identifier: string, name: string) => {
    return http().get(`/api/${org_identifier}/functions/${name}`);
  },
  update: (org_identifier: string, data: any) => {
    return http()
      .put(`/api/${org_identifier}/functions/${data.name}`, data)
      .then((res) => {
        analytics.track("function_updated");
        return res;
      });
  },
  delete: (org_identifier: string, transform_name: string, force?: boolean) => {
    const url = `/api/${org_identifier}/functions/${transform_name}`;
    const config = force ? { params: { force: true } } : {};
    return http()
      .delete(url, config)
      .then((res) => {
        analytics.track("function_deleted", { count: 1 });
        return res;
      });
  },
  bulkDelete: (org_identifier: string, data: any) => {
    return http()
      .delete(`/api/${org_identifier}/functions/bulk`, { data })
      .then((res) => {
        const count = res.data?.successful?.length ?? 0;
        if (count > 0) analytics.track("function_deleted", { count });
        return res;
      });
  },
  create_with_index: (
    org_identifier: string,
    stream_name: string,
    stream_type: string,
    data: any,
  ) => {
    return http().put(
      `/api/${org_identifier}/${stream_name}/functions/${data.name}?type=${stream_type}`,
      data,
    );
  },
  delete_stream_function: (
    org_identifier: string,
    stream_name: string,
    stream_type: string,
    transform_name: string,
  ) => {
    return http().delete(
      `/api/${org_identifier}/${stream_name}/functions/${transform_name}?type=${stream_type}`,
    );
  },
  stream_function: (org_identifier: string, stream_name: string, stream_type: string) => {
    return http().get(
      `/api/${org_identifier}/streams/${stream_name}/functions?type=${stream_type}`,
    );
  },
  apply_stream_function: (
    org_identifier: string,
    stream_name: string,
    stream_type: string,
    function_name: string,
    data: any,
  ) => {
    return http().put(
      `/api/${org_identifier}/streams/${stream_name}/functions/${function_name}?type=${stream_type}`,
      data,
    );
  },
  remove_stream_function: (
    org_identifier: string,
    stream_name: string,
    stream_type: string,
    function_name: string,
  ) => {
    return http().delete(
      `/api/${org_identifier}/streams/${stream_name}/functions/${function_name}?type=${stream_type}`,
    );
  },
  /** `securityList` records a threat-intel table as a Security list, so the list rules apply. */
  create_enrichment_table: (
    org_identifier: string,
    table_name: string,
    data: any,
    append: boolean,
    securityList: boolean = false,
  ) => {
    const marker = securityList ? "&security_list=true" : "";
    return http({ headers: { "Content-Type": "multipart/form-data" } })
      .post(
        `/api/${org_identifier}/enrichment_tables/${table_name}?append=${append}${marker}`,
        data,
      )
      .then((res) => {
        analytics.track("enrichment_table_uploaded", { source: "file", append, reload: false });
        return res;
      });
  },
  create_enrichment_table_from_url: (
    org_identifier: string,
    table_name: string,
    url: string,
    append_data: boolean,
    resume: boolean = false,
    retry: boolean = false,
    replace_failed: boolean = false,
    securityList: boolean = false,
  ) => {
    const marker = securityList ? "&security_list=true" : "";
    return http()
      .post(
        `/api/${org_identifier}/enrichment_tables/${table_name}/url?append=${append_data}&resume=${resume}&retry=${retry}${marker}`,
        { url, replace_failed },
      )
      .then((res) => {
        analytics.track("enrichment_table_uploaded", {
          source: "url",
          append: append_data,
          reload: retry,
        });
        return res;
      });
  },
  get_all_enrichment_table_statuses: (org_identifier: string, signal?: AbortSignal) => {
    const url = `/api/${org_identifier}/enrichment_tables/status`;
    return signal ? http().get(url, { signal }) : http().get(url);
  },
  test: (org_identifier: string, data: TestFunctionPayload) => {
    return http()
      .post(`/api/${org_identifier}/functions/test`, data)
      .then((res) => {
        analytics.track("function_tested");
        return res;
      });
  },
};

export default jstransform;
