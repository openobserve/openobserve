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

import { statusVariant } from "@/lib/core/Table/cells/statusVariant";
import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";

const STATUS_LABELS: Record<string, I18nKey> = {
  pending: "aiObservability.experiments.statusLabel.pending",
  queued: "aiObservability.experiments.statusLabel.queued",
  running: "aiObservability.experiments.statusLabel.running",
  in_progress: "aiObservability.experiments.statusLabel.in_progress",
  scoring: "aiObservability.experiments.statusLabel.scoring",
  completed: "aiObservability.experiments.statusLabel.completed",
  ok: "aiObservability.experiments.statusLabel.ok",
  skipped: "aiObservability.experiments.statusLabel.skipped",
  error: "aiObservability.experiments.statusLabel.error",
  failed: "aiObservability.experiments.statusLabel.failed",
  cancelled: "aiObservability.experiments.statusLabel.cancelled",
  execution_failed: "aiObservability.experiments.statusLabel.execution_failed",
  scoring_failed: "aiObservability.experiments.statusLabel.scoring_failed",
  task_failed: "aiObservability.experiments.statusLabel.task_failed",
  score_failed: "aiObservability.experiments.statusLabel.score_failed",
};

/** An experiment, run or trial status in the reader's language; a status the app does not know yet keeps the server's word. */
export function experimentStatusLabel(status: string, t: TranslateFn): I18nText {
  const key = STATUS_LABELS[status];
  return key ? t(key) : statusVariant(status, "eval").label;
}
