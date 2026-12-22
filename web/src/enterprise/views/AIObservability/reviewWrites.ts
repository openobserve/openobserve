// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { reactive } from "vue";
import { onQueryPurge } from "@/composables/query/queryClient";

export interface ReviewDraft {
  scores: Record<string, number | string | undefined>;
  comment: string;
  submissionId: string | null;
  /** The score config row each score was given for, by config id. */
  rowIds: Record<string, string>;
  /** Scores were dropped on an earlier restore and may still be missing. */
  scoresCleared: boolean;
}

export interface ReviewWrite {
  phase: "saving" | "saved" | "failed";
  /** The submission being written, so a page can tell it from newer edits. */
  submissionId: string;
  /** What to restore when the reviewer returns; null once saved or purged. */
  draft: ReviewDraft | null;
}

/** Outlives the page, so leaving and reopening the workbench can neither repeat nor lose a review. */
export const reviewWrites = reactive(new Map<string, ReviewWrite>());

// A write in flight keeps only its lock: reviews are append-only, so its item stays blocked until it settles.
onQueryPurge(() => {
  for (const [key, write] of reviewWrites) {
    if (write.phase === "saving") write.draft = null;
    else reviewWrites.delete(key);
  }
});

export function reviewKey(org: string, queueId: string, itemId: string): string {
  return JSON.stringify([org, queueId, itemId]);
}

export function startReviewWrite(key: string, submissionId: string, draft: ReviewDraft) {
  reviewWrites.set(key, { phase: "saving", submissionId, draft });
}

export function settleReviewWrite(key: string, saved: boolean) {
  const write = reviewWrites.get(key);
  if (!write) return;
  if (saved) {
    write.draft = null;
    write.phase = "saved";
  } else if (write.draft) {
    write.phase = "failed";
  } else {
    reviewWrites.delete(key);
  }
}
