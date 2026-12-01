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
import alertSources, { type AlertSourceIntegration } from "./alert_sources";
import { alertSourceKeys } from "./alert_sources.querykeys";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";

export const alertSourcesQuery = (org: string) =>
  queryOptions({
    queryKey: alertSourceKeys.list(org),
    queryFn: async () => (await alertSources.list(org)).data?.integrations ?? [],
    staleTime: LIVE_STALE_TIME,
  });

export const rotateAlertSourceMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => (await alertSources.rotate(org, id)).data,
    onMutate: (_id, { client }) => client.cancelQueries({ queryKey: alertSourceKeys.list(org) }),
    onSuccess: ({ token }, id, _result, { client }) => {
      client.setQueryData<AlertSourceIntegration[]>(alertSourceKeys.list(org), (rows) =>
        rows?.map((row) =>
          row.id === id ? { ...row, token, url: row.url?.replace(/[^/]+$/, () => token) } : row,
        ),
      );
    },
    meta: { silentError: true },
  });

export const createChangeEventsCredentialMutation = (org: string) =>
  mutationOptions({
    mutationFn: () =>
      alertSources.create(org, { name: "ci-change-events", source_type: "change_events" }),
    meta: { invalidates: [alertSourceKeys.list(org)], awaitInvalidation: true, silentError: true },
  });
