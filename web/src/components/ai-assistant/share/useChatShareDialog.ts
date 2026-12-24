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

import { computed, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { orgUsersQuery } from "@/services/users.queries";
import { isAdminInMembers, orgAdminFlag } from "./chatShare";

/** Org admin of the selected org: the server's flag, else the member list the IAM pages read, fetched only while `enabled`. */
export function useIsOrgAdmin(orgId: Ref<string>, enabled: Ref<boolean>) {
  const store = useStore();
  const explicit = computed(() => orgAdminFlag(store.state));
  const membersQuery = useQuery(() =>
    Object.assign(orgUsersQuery(orgId.value), {
      enabled: enabled.value && explicit.value === undefined && !!orgId.value,
    }),
  );
  return computed(
    () => explicit.value ?? isAdminInMembers(membersQuery.data.value, store.state.userInfo?.email),
  );
}
