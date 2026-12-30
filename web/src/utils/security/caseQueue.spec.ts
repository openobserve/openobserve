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
import { activeView, handedToSince, sameFilters, slaBadge, spanText, teamLabel } from "./caseQueue";
import type { QueueFilters, QueueView } from "@/services/securityCases";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

const filters = (f: Partial<QueueFilters> = {}): QueueFilters => ({
  status: [],
  priority: [],
  team: [],
  sla: [],
  ...f,
});

describe("caseQueue", () => {
  it("names the clock and whether it is overdue", () => {
    const due = {
      state: "due_soon" as const,
      clock: "ack" as const,
      due_at: (NOW + 10 * MIN) * 1000,
    };
    expect(slaBadge(due, NOW)).toEqual({ key: "siem.queue.sla.ackDue", minutes: 10 });
    const late = {
      state: "breached" as const,
      clock: "resolve" as const,
      due_at: (NOW - 90 * MIN) * 1000,
    };
    expect(slaBadge(late, NOW)).toEqual({ key: "siem.queue.sla.resolveOverdue", minutes: -90 });
  });

  it("is not overdue in the last minute before the deadline", () => {
    const soon = {
      state: "due_soon" as const,
      clock: "ack" as const,
      due_at: (NOW + 20_000) * 1000,
    };
    expect(slaBadge(soon, NOW).key).toBe("siem.queue.sla.ackDue");
    const past = {
      state: "due_soon" as const,
      clock: "ack" as const,
      due_at: (NOW - 20_000) * 1000,
    };
    expect(slaBadge(past, NOW).key).toBe("siem.queue.sla.ackOverdue");
  });

  it("prints spans in minutes, hours and days", () => {
    expect(spanText(0)).toBe("1 min");
    expect(spanText(-45)).toBe("45 min");
    expect(spanText(185)).toBe("3 h 5 min");
    expect(spanText(24 * 60 + 4 * 60)).toBe("1 d 4 h");
    expect(spanText(48 * 60)).toBe("2 d");
  });

  it("matches a view only on exactly its filters, in any order", () => {
    const mine = filters({ status: ["open", "acknowledged"], assignee: "me" });
    expect(sameFilters(mine, filters({ status: ["acknowledged", "open"], assignee: "me" }))).toBe(
      true,
    );
    expect(sameFilters(mine, filters({ status: ["open"], assignee: "me" }))).toBe(false);
    expect(sameFilters(filters({ sort: "activity" }), filters())).toBe(true);
    const views = [{ id: "builtin:my_open", filters: mine } as QueueView];
    expect(activeView(views, mine)?.id).toBe("builtin:my_open");
    expect(activeView(views, filters())).toBeUndefined();
  });

  it("names the picked view when two views share its filters, and no view when unsure", () => {
    const same = filters({ status: ["open"] });
    const views = [
      { id: "first", filters: same } as QueueView,
      { id: "second", filters: same } as QueueView,
    ];
    expect(activeView(views, same, "second")?.id).toBe("second");
    expect(activeView(views, same)).toBeUndefined();
    expect(activeView(views, filters(), "second")).toBeUndefined();
  });

  it("names a case's team, or says the team is gone", () => {
    const teams = [{ id: "cloud", name: "Cloud", members: [] }];
    expect(teamLabel(teams, "cloud")).toEqual({ name: "Cloud", removed: false });
    expect(teamLabel(teams, "gone")).toEqual({ name: null, removed: true });
    expect(teamLabel(teams, null)).toEqual({ name: null, removed: false });
  });

  it("counts only cases handed to this analyst since the last visit", () => {
    const rows = [
      { assigned_to: "Lee@acme.io", handed_off_at: (NOW + MIN) * 1000 },
      { assigned_to: "lee@acme.io", handed_off_at: (NOW - MIN) * 1000 },
      { assigned_to: "dana@acme.io", handed_off_at: (NOW + MIN) * 1000 },
      { assigned_to: "lee@acme.io", handed_off_at: null },
    ];
    expect(handedToSince(rows, "lee@acme.io", NOW)).toBe(1);
  });
});
