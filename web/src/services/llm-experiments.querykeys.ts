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

import { orgKey } from "@/composables/query/keys";

/** Keys only, so another domain can drop this scope without importing this domain's transport (no import cycle). */
export const experimentKeys = {
  all: (org: string) => orgKey(org, "experiments"),
  /** `datasetId` scopes the request, so it forks the entry rather than sharing one. */
  list: (org: string, datasetId?: string) =>
    datasetId ? orgKey(org, "experiments", "list", datasetId) : orgKey(org, "experiments", "list"),
  /** Rows without a summary read differently (`status` is execution-only), so they never share the summarized entry. */
  bareList: (org: string) => orgKey(org, "experiments", "bareList"),
  compare: (org: string, baselineId: string, candidateId: string) =>
    orgKey(org, "experiments", "compare", baselineId, candidateId),
};

export const remoteTaskKeys = {
  all: (org: string) => orgKey(org, "remoteTasks"),
  list: (org: string) => orgKey(org, "remoteTasks", "list"),
};
