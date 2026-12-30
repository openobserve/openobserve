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
import { orgKey } from "@/composables/query/keys";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import securityIntelFeeds, { type Feed, type FeedInput } from "./securityIntelFeeds";

export const securityIntelFeedKeys = {
  list: (org: string) => orgKey(org, "security", "intel", "feeds"),
};

/** The org's scheduled threat-intel feeds with each one's last sync health. */
export const intelFeedsQuery = (org: string) =>
  queryOptions({
    queryKey: securityIntelFeedKeys.list(org),
    queryFn: async ({ signal }): Promise<Feed[]> =>
      (await securityIntelFeeds.list(org, signal)).data?.feeds ?? [],
    staleTime: LIVE_STALE_TIME,
  });

/** Every write shows the server's refusal itself, so the default error toast stays quiet. */
export const saveIntelFeedMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ id, body }: { id?: string; body: FeedInput }) =>
      (id
        ? await securityIntelFeeds.update(org, id, body)
        : await securityIntelFeeds.create(org, body)
      ).data,
    meta: { invalidates: [securityIntelFeedKeys.list(org)], silentError: true },
  });

export const deleteIntelFeedMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => {
      await securityIntelFeeds.remove(org, id);
    },
    meta: { invalidates: [securityIntelFeedKeys.list(org)], silentError: true },
  });

export const syncIntelFeedMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => (await securityIntelFeeds.sync(org, id)).data,
    meta: { invalidates: [securityIntelFeedKeys.list(org)], silentError: true },
  });
