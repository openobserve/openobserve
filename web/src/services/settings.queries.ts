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

import { queryOptions } from "@tanstack/vue-query";
import settings from "./settings";
import { settingKeys } from "./settings.querykeys";
import { NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";

/** Every setting of one category by key, as `GET settings/v2?category=` answers. */
export type CategorySettings = Record<string, { setting_value?: unknown } | undefined>;

// Memory only: favourites are rewritten whole, so a disk copy would drop what another device saved.
export const settingQuery = (org: string, key: string, userId?: string) =>
  queryOptions({
    queryKey: settingKeys.one(org, key, userId),
    queryFn: async (): Promise<unknown> => {
      try {
        return (await settings.getSetting(org, key, userId)).data?.setting_value ?? null;
      } catch (e: any) {
        // "Never set" is a normal state, and a 403 is permanent for the role; cache both as null so neither re-requests on every mount.
        if (e?.response?.status === 404 || e?.response?.status === 403) return null;
        throw e;
      }
    },
    staleTime: NORMAL_STALE_TIME,
  });

// Memory only for the same reason: the Home pin list is rewritten whole.
export const settingCategoryQuery = (org: string, category: string, userId?: string) =>
  queryOptions({
    queryKey: settingKeys.category(org, category, userId),
    queryFn: async (): Promise<CategorySettings> => {
      try {
        return (await settings.listSettings(org, userId, category)).data ?? {};
      } catch (e: any) {
        // A 403 is permanent for the role, as in settingQuery.
        if (e?.response?.status === 403) return {};
        throw e;
      }
    },
    staleTime: NORMAL_STALE_TIME,
  });
