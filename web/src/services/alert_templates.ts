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

const template = {
  create: ({ org_identifier, data }: any) => {
    return http()
      .post(`/api/${org_identifier}/alerts/templates`, data)
      .then((res) => {
        analytics.track("alert_template_created");
        return res;
      });
  },
  update: ({ org_identifier, template_name, data }: any) => {
    return http()
      .put(`/api/${org_identifier}/alerts/templates/${encodeURIComponent(template_name)}`, data)
      .then((res) => {
        analytics.track("alert_template_updated");
        return res;
      });
  },
  list: ({ org_identifier, applies_to, type, include_usage, skipAccessToast }: any) => {
    const url = `/api/${org_identifier}/alerts/templates`;
    const quiet = skipAccessToast ? { skipAccessToast: true } : {};
    if (!applies_to && !type && !include_usage)
      return skipAccessToast ? http().get(url, quiet) : http().get(url);
    const params: Record<string, string> = {};
    if (applies_to) params.applies_to = applies_to;
    if (type) params.type = type;
    if (include_usage) params.include_usage = "true";
    return http().get(url, { params, ...quiet });
  },
  get_by_name: ({ org_identifier, template_name }: any) => {
    return http().get(
      `/api/${org_identifier}/alerts/templates/${encodeURIComponent(template_name)}`,
    );
  },
  delete: ({ org_identifier, template_name }: any) => {
    return http()
      .delete(`/api/${org_identifier}/alerts/templates/${encodeURIComponent(template_name)}`)
      .then((res) => {
        analytics.track("alert_template_deleted", { count: 1 });
        return res;
      });
  },
  bulkDelete: (org_identifier: string, data: any) => {
    return http()
      .delete(`/api/${org_identifier}/alerts/templates/bulk`, { data })
      .then((res) => {
        const count = res.data?.successful?.length ?? 0;
        if (count > 0) analytics.track("alert_template_deleted", { count });
        return res;
      });
  },
  get_system_templates: ({ org_identifier }: any) => {
    return http().get(`/api/${org_identifier}/alerts/templates/system/prebuilt`);
  },
  // Renders a template against the sample of `data.kind` and returns the variable groups.
  preview: ({ org_identifier, data }: any) => {
    return http().post(`/api/${org_identifier}/alerts/templates/preview`, data);
  },
};

export default template;
