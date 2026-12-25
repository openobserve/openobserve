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
import { LIVE_STALE_TIME, NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import securityHunts, {
  type Bookmark,
  type BookmarkDraft,
  type Hunt,
  type HuntCaseRequest,
  type HuntDraft,
  type HuntTemplate,
} from "./securityHunts";
import { securityCaseKeys } from "./securityCases.queries";

export const securityHuntKeys = {
  all: (org: string) => orgKey(org, "security", "hunts"),
  list: (org: string) => orgKey(org, "security", "hunts", "list"),
  templates: (org: string) => orgKey(org, "security", "hunts", "templates"),
  bookmarks: (org: string, id: string) => orgKey(org, "security", "hunts", "bookmarks", id),
};

/** The org's hunts; a scheduled run changes `lastRun`, so it reads on the live tier. */
export const huntsQuery = (org: string) =>
  queryOptions({
    queryKey: securityHuntKeys.list(org),
    queryFn: async (): Promise<Hunt[]> => (await securityHunts.list(org)).data?.hunts ?? [],
    staleTime: LIVE_STALE_TIME,
  });

/** The bundled library ships with the server, so it only changes on an upgrade. */
export const huntTemplatesQuery = (org: string) =>
  queryOptions({
    queryKey: securityHuntKeys.templates(org),
    queryFn: async (): Promise<HuntTemplate[]> =>
      (await securityHunts.templates(org)).data?.templates ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

export const huntBookmarksQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: securityHuntKeys.bookmarks(org, id),
    queryFn: async (): Promise<Bookmark[]> =>
      (await securityHunts.bookmarks(org, id)).data?.bookmarks ?? [],
    staleTime: LIVE_STALE_TIME,
  });

export const createHuntMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (draft: HuntDraft) => (await securityHunts.create(org, draft)).data,
    meta: { invalidates: [securityHuntKeys.list(org)], silentError: true },
  });

export const updateHuntMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ id, draft }: { id: string; draft: HuntDraft }) =>
      (await securityHunts.update(org, id, draft)).data,
    meta: { invalidates: [securityHuntKeys.list(org)], silentError: true },
  });

export const deleteHuntMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => {
      await securityHunts.remove(org, id);
    },
    meta: { invalidates: [securityHuntKeys.all(org)], silentError: true },
  });

/** A bookmark changes the hunt's count as well as its list. */
export const addBookmarkMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ huntId, draft }: { huntId: string; draft: BookmarkDraft }) =>
      (await securityHunts.addBookmark(org, huntId, draft)).data,
    meta: { invalidates: [securityHuntKeys.all(org)], silentError: true },
  });

export const deleteBookmarkMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ huntId, bookmarkId }: { huntId: string; bookmarkId: string }) => {
      await securityHunts.removeBookmark(org, huntId, bookmarkId);
    },
    meta: { invalidates: [securityHuntKeys.all(org)], silentError: true },
  });

export const promoteHuntMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (req: HuntCaseRequest) => (await securityHunts.promoteToCase(org, req)).data,
    meta: { invalidates: [securityCaseKeys.all(org)], silentError: true },
  });
