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
import { expect, it } from "vitest";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import { incidentFixture, rcaFixture } from "./incidentHeader.fixtures";
import { statusUpdateDraft } from "./statusUpdateDraft";

const t = i18n.global.t as unknown as TranslateFn;
const link = "https://o2.example/web/incidents/inc-1";
const draft = (over = {}) =>
  statusUpdateDraft(t, { incident: incidentFixture(over), zone: "UTC", link }).split("\n");

it("says what the incident says, and leaves out what it does not know", () => {
  const lines = draft();
  expect(lines[0]).toBe("pod_oom_killed");
  expect(lines[1]).toBe("Severity P1 (Critical) · Open · dev-a");
  expect(lines[2]).toContain("16:03");
  expect(lines[2]).toContain("17:03");
  expect(lines[2]).toContain("(UTC)");
  expect(lines.slice(3)).toEqual(["Nobody owns it yet.", link]);
});

it("adds the owner and the likely cause", () => {
  const lines = draft({ assigned_to: "zoe@example.com", rca: rcaFixture(), group_values: {} });
  expect(lines[1]).toBe("Severity P1 (Critical) · Open");
  expect(lines.slice(3)).toEqual([
    "Owner: zoe@example.com.",
    "Likely cause from the AI analysis: A new image uses more memory than its limit.",
    link,
  ]);
});

it("uses the id and the raw severity when it knows no better", () => {
  const lines = draft({ title: "", severity: "P9" });
  expect(lines[0]).toBe("inc-1");
  expect(lines[1]).toBe("P9 · Open · dev-a");
});
