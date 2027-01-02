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
import type { TranslateFn } from "@/types/i18n";
import { rcaRunLabel, rcaRunTime } from "./rcaRunLabel";

const t = i18n.global.t as unknown as TranslateFn;

describe("rcaRunLabel", () => {
  it("uses the server's run number, and never makes one up", () => {
    expect(rcaRunLabel(t, { run_number: 4 }, "Oct 9, 08:53 UTC")).toBe("Run 4 · Oct 9, 08:53 UTC");
    expect(rcaRunLabel(t, {}, "Oct 9, 08:53 UTC")).toBe("Oct 9, 08:53 UTC");
  });

  it("says that a run is live, with its number or else its time", () => {
    expect(rcaRunLabel(t, { run_number: 4 }, "08:53", true)).toContain("4");
    const unnumbered = rcaRunLabel(t, {}, "08:53", true);
    expect(unnumbered).toContain("08:53");
    expect(unnumbered).not.toMatch(/Run \d/);
  });

  it("names the time zone the run's own date was in", () => {
    const july = Date.parse("2026-07-18T15:13:00Z") * 1000;
    const december = Date.parse("2026-12-18T15:13:00Z") * 1000;
    expect(rcaRunTime(july, "America/New_York")).toBe("Jul 18, 11:13 EDT");
    expect(rcaRunTime(december, "America/New_York")).toBe("Dec 18, 10:13 EST");
  });
});
