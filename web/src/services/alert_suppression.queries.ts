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
import alertSuppression from "./alert_suppression";
import { alertSuppressionKeys } from "./alert_suppression.querykeys";
import { NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import type { SuppressionEvaluateRequest } from "@/ts/interfaces/alert";

// The catalog changes only with a server release.
export const suppressionFunctionsQuery = (org: string) =>
  queryOptions({
    queryKey: alertSuppressionKeys.functions(org),
    queryFn: () => alertSuppression.functions(org),
    staleTime: NORMAL_STALE_TIME,
  });

/** The Test button: a dry run that writes nothing, so it invalidates nothing. */
export const suppressionEvaluateMutation = (org: string) =>
  mutationOptions({
    mutationFn: (body: SuppressionEvaluateRequest) => alertSuppression.evaluate(org, body),
  });
