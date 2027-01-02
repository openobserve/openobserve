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

import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import { rcaSummary } from "@/test/unit/fixtures/rcaThread";
import type { TranslateFn } from "@/types/i18n";
import { causeView, type CauseInput } from "./causeCard";

const t = i18n.global.t as unknown as TranslateFn;
const view = (rca: CauseInput["rca"], over: Partial<CauseInput> = {}) =>
  causeView(t, {
    rca,
    incident: { severity: "P1", rca_off_reason: null },
    rcaEnabled: true,
    now: 0,
    zone: "UTC",
    ...over,
  });
const previous = {
  run_id: "run-1",
  outcome: "root_cause_identified",
  confidence: "medium",
  ended_at: 1,
  headline: "The old image",
} as const;

describe("causeView", () => {
  it("offers the first analysis, with the stored reason why none ran", () => {
    expect(view(null)).toMatchObject({ start: "first", detail: null, answer: null, pill: null });
    const refused = view(null, { incident: { severity: "P1", rca_off_reason: "quota_exceeded" } });
    expect(refused.detail).toBe("The organization had reached its AI analysis limit.");
  });

  it("offers nothing where the analysis is off or not licensed", () => {
    expect(view(null, { rcaEnabled: false }).start).toBeNull();
    expect(view(null, { rcaEnabled: false, lockedReason: "Locked" as never })).toMatchObject({
      start: null,
      detail: "Locked",
    });
  });

  it("shows a live run's real stage, and none before it has one", () => {
    const running = view(
      rcaSummary({ state: "running", summary: { stage_index: 3, stage_count: 6, previous } }),
    );
    expect(running).toMatchObject({
      pill: { label: "Analysis running", spinner: true },
      progress: { value: 0.5, label: "Stage 3/6" },
      earlier: "The old image",
      start: null,
    });
    expect(view(rcaSummary({ state: "running" })).progress).toEqual({ value: null, label: null });
  });

  it("says when a live run went quiet", () => {
    const quiet = view(rcaSummary({ state: "running", stale: true, updated_at: 0 }), {
      now: 600_000,
    });
    expect(quiet.pill).toMatchObject({ spinner: false, tone: "warn" });
    expect(quiet.detail).toBe("no update for 10m");
  });

  it("says what a waiting run needs, and until when", () => {
    const deadline = Date.parse("2025-12-09T16:30:00Z") * 1000;
    const waiting = view(
      rcaSummary({
        state: "waiting_input",
        summary: { detail: "Change history", deadline_at: deadline },
      }),
    );
    expect(waiting.detail).toBe("Change history · until 16:30 UTC");
  });

  it("gives a finished run's answer with its outcome and band", () => {
    const done = view(
      rcaSummary({
        state: "completed",
        outcome: "root_cause_identified",
        confidence: "medium",
        summary: { headline: " A new image " },
      }),
    );
    expect(done).toMatchObject({
      pill: { label: "Root cause identified", tone: "ok" },
      band: "medium",
      answer: "A new image",
      start: null,
    });
  });

  it("does not invent an answer for a run that has none", () => {
    const none = view(rcaSummary({ state: "completed", outcome: "inconclusive" }));
    expect(none).toMatchObject({ answer: null, text: "The analysis did not find one cause." });
    const legacy = view(rcaSummary({ state: "completed" }));
    expect(legacy).toMatchObject({ pill: { label: "Analyzed" }, answer: null });
    expect(legacy.text).toBe("The analysis finished. Open it to read the answer.");
    const blocked = view(
      rcaSummary({ state: "completed", outcome: "blocked", summary: { detail: "Needs logs" } }),
    );
    expect(blocked.detail).toBe("Needs logs");
  });

  it("keeps the earlier answer when a newer run stops, and offers another run", () => {
    const failed = view(
      rcaSummary({ state: "failed", summary: { detail: "It timed out.", previous } }),
    );
    expect(failed).toMatchObject({
      pill: { label: "Failed", tone: "err" },
      text: "No cause found yet.",
      detail: "It timed out.",
      earlier: "The old image",
      start: "again",
    });
    const cancelled = view(
      rcaSummary({ state: "cancelled", summary: { cancelled_by: "a.rao@o2.ai" } }),
    );
    expect(cancelled).toMatchObject({ detail: "Cancelled by a.rao", start: "again" });
  });
});
