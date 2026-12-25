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
import type { SilenceView } from "@/services/securitySources";
import type { TranslateFn } from "@/types/i18n";
import {
  MAX_GAP_MINUTES,
  MIN_GAP_MINUTES,
  cadenceValue,
  durationText,
  expectedText,
  minutesSinceData,
  silenceBadge,
  validGap,
} from "./silence";

const t = ((key: string, named?: Record<string, unknown>) =>
  named ? `${key} ${JSON.stringify(named)}` : key) as unknown as TranslateFn;

const NOW = Date.UTC(2026, 11, 25, 12);
const view = (over: Partial<SilenceView> = {}): SilenceView => ({
  mode: "learned",
  expected_gap_minutes: 120,
  busy_hours: 120,
  learned_hours: 168,
  last_data_us: (NOW - 3 * 3_600_000) * 1000,
  silent: true,
  silent_since_us: null,
  outage: false,
  settle_minutes: 15,
  ...over,
});

describe("durationText", () => {
  it("reads minutes as the largest whole unit", () => {
    expect(durationText(t, 30)).toContain("spanShort.minutes");
    expect(durationText(t, 60)).toContain('spanShort.hours {"n":1}');
    expect(durationText(t, 1440)).toContain('spanShort.days {"n":1}');
    expect(durationText(t, 185)).toContain('spanShort.hours {"n":3}');
  });
});

describe("expectedText", () => {
  it("names the learned, override and type-default expectation", () => {
    expect(expectedText(t, view())).toContain("silence.expectedLearned");
    expect(expectedText(t, view())).toContain('"busy":120');
    expect(expectedText(t, view({ mode: "override", expected_gap_minutes: 10 }))).toContain(
      "silence.expectedOverride",
    );
    const learning = expectedText(t, view({ mode: "type_default", learned_hours: 40 }));
    expect(learning).toContain("silence.expectedDefault");
    expect(learning).toContain('"hours":40');
  });
});

describe("silenceBadge", () => {
  it("shows the time since last data only for a silent source", () => {
    const badge = silenceBadge(t, view(), NOW);
    expect(badge?.label).toContain("silence.silentFor");
    expect(badge?.label).toContain("spanShort.hours");
    expect(badge?.tooltip).toContain("silence.expectedLearned");
    expect(silenceBadge(t, view({ silent: false }), NOW)).toBeNull();
    expect(silenceBadge(t, undefined, NOW)).toBeNull();
  });

  it("names the outage a silent source was filed under", () => {
    expect(silenceBadge(t, view({ outage: true }), NOW)?.tooltip).toContain("silence.outageHint");
  });

  it("reads a source with no data as silent without a duration", () => {
    expect(minutesSinceData(view({ last_data_us: 0 }), NOW)).toBeNull();
    expect(silenceBadge(t, view({ last_data_us: 0 }), NOW)?.label).toBe(
      "siem.sources.silence.silent",
    );
  });
});

describe("validGap and cadenceValue", () => {
  it("accepts whole minutes within the server's bounds", () => {
    expect(validGap(MIN_GAP_MINUTES)).toBe(true);
    expect(validGap(MAX_GAP_MINUTES)).toBe(true);
    expect(validGap(MIN_GAP_MINUTES - 1)).toBe(false);
    expect(validGap(MAX_GAP_MINUTES + 1)).toBe(false);
    expect(validGap(7.5)).toBe(false);
    expect(validGap("30")).toBe(false);
  });

  it("sends null to learn and minutes to override", () => {
    expect(cadenceValue("learned", 30)).toBeNull();
    expect(cadenceValue("override", 30)).toBe(30);
  });
});
