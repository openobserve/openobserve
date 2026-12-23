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

import { computed, type ComputedRef } from "vue";
import { useQuery } from "@tanstack/vue-query";

import config from "@/aws-exports";
import { useOrgId } from "@/composables/query/useOrgId";
import { secretsListQuery } from "@/services/secrets.queries";
import { foldSecretName } from "@/views/Secrets/secretStore";
import { hasRef } from "./secretRefs";

/** The upper-cased names in the org's secrets list, read only while `value` holds a ref; null until it loads. */
export function useKnownSecretNames(value: () => string): ComputedRef<ReadonlySet<string> | null> {
  const orgId = useOrgId();
  const list = useQuery(() => {
    // The org is read only for a ref, so a field without one needs no store.
    const org = hasRef(value()) && config.isEnterprise === "true" ? orgId.value : "";
    return Object.assign(secretsListQuery(org), { enabled: !!org });
  });
  // Refs match names without case, so the set holds the upper-cased form `usesText` looks up.
  return computed(() =>
    list.data.value ? new Set(list.data.value.secrets.map((s) => foldSecretName(s.name))) : null,
  );
}
