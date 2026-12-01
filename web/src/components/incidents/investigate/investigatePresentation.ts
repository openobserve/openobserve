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

import type {
  RcaDisproofCheck,
  RcaEvidenceVerdict,
  RcaRunItem,
  RcaRunSummary,
  RcaSkippedPage,
  RcaSummaryHypothesis,
} from "@/services/incidents";
import type { TranslateFn } from "@/types/i18n";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { userLocalPart } from "@/utils/incidents/rcaCell";

export function runName(run: RcaRunItem, timezone: string, t: TranslateFn) {
  return run.run_number === undefined
    ? respondTime(run.started_at, timezone)
    : t("alerts.incidents.investigate.runNumber", { number: run.run_number });
}

export function runLabel(run: RcaRunItem, timezone: string, t: TranslateFn, author?: string) {
  const trigger = t(`alerts.incidents.investigate.trigger.${run.trigger}`, {
    user: author && author !== run.started_by ? author : userLocalPart(run.started_by),
  });
  const start = respondTime(run.started_at, timezone);
  return [run.run_number === undefined ? undefined : runName(run, timezone, t), trigger, start]
    .filter(Boolean)
    .join(" · ");
}

export function skippedPageLine(
  page: RcaSkippedPage,
  coveringRun: RcaRunItem | undefined,
  timezone: string,
  t: TranslateFn,
) {
  const cover =
    page.covering_run_number !== undefined
      ? t("alerts.incidents.investigate.runNumber", { number: page.covering_run_number })
      : coveringRun
        ? runName(coveringRun, timezone, t)
        : t("alerts.incidents.investigate.coveringRun");
  const line = t("alerts.incidents.investigate.skipped", {
    time: respondTime(page.at_us, timezone),
    run: cover,
  });
  return page.reason === "cooling_down" && page.retry_after_us !== undefined
    ? `${line} · ${t("alerts.incidents.investigate.until", {
        time: respondTime(page.retry_after_us, timezone),
      })}`
    : line;
}

export const hypothesisCheckOrder: readonly RcaDisproofCheck["check"][] = [
  "temporal_precedence",
  "path",
  "amplifier",
  "silence",
];

export function checkResult(hypothesis: RcaSummaryHypothesis, check: RcaDisproofCheck["check"]) {
  return hypothesis.checks?.find((item) => item.check === check)?.result ?? "unchecked";
}

export function hypothesisLedger(hypothesis: RcaSummaryHypothesis, t: TranslateFn) {
  const lines: string[] = [];
  if (hypothesis.prediction) {
    lines.push(t("alerts.incidents.investigate.predicts", { text: hypothesis.prediction }));
  }
  if (hypothesis.refutation) {
    lines.push(t("alerts.incidents.investigate.refutes", { text: hypothesis.refutation }));
  }
  if (hypothesis.checks?.length) {
    lines.push(
      hypothesisCheckOrder
        .map((check) => {
          return t("alerts.incidents.investigate.checkResult", {
            check: t(`alerts.incidents.investigate.check.${check}`),
            result: t(`alerts.incidents.investigate.result.${checkResult(hypothesis, check)}`),
          });
        })
        .join(" · "),
    );
  }
  return lines;
}

type CapturedCountUnit = "rows" | "matches" | "traces" | "samples";

export function parseCapturedEvidenceSummary(summary: string): {
  description: string;
  count?: { value: number; unit: CapturedCountUnit };
} {
  const parts = summary.split(/\s*·\s*/);
  const index = parts.findIndex((part) =>
    /^(?:\d{1,3}(?:,\d{3})+|\d+) (?:rows?|match(?:es)?|traces?|points?|samples?)$/i.test(part),
  );
  if (index < 0) return { description: summary };

  const [quantity, label] = parts[index].toLowerCase().split(" ");
  const unit = label.startsWith("match")
    ? "matches"
    : label.startsWith("row")
      ? "rows"
      : label.startsWith("trace")
        ? "traces"
        : "samples";
  const totalIndex =
    unit === "rows"
      ? parts.findIndex((part) => /^(?:\d{1,3}(?:,\d{3})+|\d+) total$/i.test(part))
      : -1;
  const value = Number(
    (totalIndex < 0 ? quantity : parts[totalIndex].split(" ")[0]).replaceAll(",", ""),
  );
  if (!Number.isSafeInteger(value)) return { description: summary };
  return {
    description: parts
      .filter((part, slot) => slot !== index && slot !== totalIndex && !/^took \d+ ms$/i.test(part))
      .join(" · "),
    count: { value, unit },
  };
}

export function evidenceGradeOptions(t: TranslateFn) {
  const grades: readonly RcaEvidenceVerdict[] = ["relevant", "irrelevant", "wrong_data"];
  return grades.map((value) => ({
    value,
    label: t(`alerts.incidents.investigate.evidenceGrade.${value}`),
    testId: `incident-evidence-grade-${value}`,
  }));
}

function ledgerKey(item: RcaSummaryHypothesis) {
  return JSON.stringify([
    item.prediction ?? "",
    item.refutation ?? "",
    hypothesisCheckOrder.map((kind) => {
      const check = item.checks?.find((entry) => entry.check === kind);
      return check ? [check.result, [...check.evidence_ids].sort()] : null;
    }),
  ]);
}

export function compareRunSummaries(previous: RcaRunSummary, selected: RcaRunSummary) {
  const previousHypotheses = new Map(previous.hypotheses.map((item) => [item.statement, item]));
  const selectedHypotheses = new Set(selected.hypotheses.map((item) => item.statement));
  const evidenceKey = (entry: RcaRunSummary["evidence"][number]) =>
    JSON.stringify([entry.link, entry.result_summary]);
  const previousEvidence = new Set(previous.evidence.map(evidenceKey));
  const selectedEvidence = new Set(selected.evidence.map(evidenceKey));
  return {
    added: selected.hypotheses.filter((item) => !previousHypotheses.has(item.statement)),
    removed: previous.hypotheses.filter((item) => !selectedHypotheses.has(item.statement)),
    changed: selected.hypotheses.flatMap((item) => {
      const before = previousHypotheses.get(item.statement);
      return before && before.status !== item.status ? [{ ...item, before: before.status }] : [];
    }),
    ledgerChanged: selected.hypotheses.flatMap((after) => {
      const before = previousHypotheses.get(after.statement);
      return before && ledgerKey(before) !== ledgerKey(after) ? [{ before, after }] : [];
    }),
    evidenceAdded: selected.evidence.filter((item) => !previousEvidence.has(evidenceKey(item))),
    evidenceRemoved: previous.evidence.filter((item) => !selectedEvidence.has(evidenceKey(item))),
  };
}
