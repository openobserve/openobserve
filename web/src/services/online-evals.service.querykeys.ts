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

/**
 * Keys only, dependency-free apart from `orgKey`, so a write in another domain
 * can drop this scope without importing this domain's transport — and so two
 * domains invalidating each other cannot form an import cycle.
 *
 * `all` is the invalidation scope; the rest are entries beneath it.
 */
export const onlineEvalKeys = {
  all: (org: string) => orgKey(org, "onlineEvals"),
  providers: (org: string) => orgKey(org, "onlineEvals", "providers"),
  scoreConfigs: (org: string) => orgKey(org, "onlineEvals", "scoreConfigs"),
  scorers: (org: string) => orgKey(org, "onlineEvals", "scorers"),
  jobs: (org: string) => orgKey(org, "onlineEvals", "jobs"),
  /** The trace header and the step panel send different start times for one trace, so the window stays out of the key. */
  targetScores: (org: string, scope: string, targetId: string) =>
    orgKey(org, "onlineEvals", "targetScores", scope, targetId),
  /** Every read on the Quality page, so its Refresh can force them together. */
  quality: (org: string) => orgKey(org, "onlineEvals", "quality"),
  qualityList: (org: string, params: Record<string, unknown>) =>
    orgKey(org, "onlineEvals", "quality", "list", params),
  qualityScores: (org: string, entityId: string, params: Record<string, unknown>) =>
    orgKey(org, "onlineEvals", "quality", "scores", entityId, params),
  qualityTimeline: (org: string, entityId: string, params: Record<string, unknown>) =>
    orgKey(org, "onlineEvals", "quality", "timeline", entityId, params),
  /** Spans never change once written, so the read window stays out of the key. */
  qualitySpans: (org: string, streamType: string, stream: string, spanIds: string[]) =>
    orgKey(org, "onlineEvals", "quality", "spans", streamType, stream, spanIds),
  judgeSpan: (org: string, evaluatorTraceId: string, scoreId: string) =>
    orgKey(org, "onlineEvals", "quality", "judgeSpan", evaluatorTraceId, scoreId),
};
