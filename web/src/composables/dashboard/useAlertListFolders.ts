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

import { computed, ref, watch, type Ref } from "vue";
import { useQuery, useQueryClient } from "@tanstack/vue-query";
import { optionalFoldersQuery } from "@/services/common.queries";
import { alertListFolderMissing } from "@/utils/dashboard/alertListPanel";

/** The alert folders, and whether `folderId` is absent from a folder list fetched since this view opened. */
export const useAlertListFolders = (
  org: Ref<string>,
  folderId: Ref<string | undefined>,
  enabled: Ref<boolean>,
) => {
  const queryClient = useQueryClient();
  const folders = useQuery(() =>
    Object.assign(optionalFoldersQuery(org.value, "alerts"), { enabled: enabled.value }),
  );
  const openedAt = Date.now();
  const checkedFolder = ref<string>();
  // A list cached before this view may predate the folder (another user made it), so ask once more first.
  watch(
    () =>
      enabled.value && alertListFolderMissing(folderId.value, folders.data.value)
        ? folderId.value
        : undefined,
    async (missing) => {
      if (!missing || checkedFolder.value === missing) return;
      if (folders.dataUpdatedAt.value < openedAt) {
        try {
          await queryClient.fetchQuery({
            ...optionalFoldersQuery(org.value, "alerts"),
            staleTime: 0,
          });
        } catch {
          // A failed recheck proves nothing, so the folder is not called unavailable.
          return;
        }
      }
      checkedFolder.value = missing;
    },
    { immediate: true },
  );
  const unavailable = computed(
    () =>
      !!folderId.value &&
      checkedFolder.value === folderId.value &&
      alertListFolderMissing(folderId.value, folders.data.value),
  );
  return { folders, unavailable };
};
