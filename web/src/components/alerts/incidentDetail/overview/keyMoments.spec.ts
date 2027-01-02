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
import type { IncidentEvent } from "@/services/incidents.queries";
import type { TranslateFn } from "@/types/i18n";
import { raw } from "@/types/i18n";
import { foldMoments, keyMoments, type KeyMoment, type KeyMomentsInput } from "./keyMoments";
import { change, firing, FIRST, HOUR, incidentOf, NOW, pageOf } from "./overview.fixtures";

const event = (type: string, hours: number, data: Record<string, unknown> = {}) =>
  ({ type, timestamp: FIRST + hours * HOUR, data }) as unknown as IncidentEvent;
const story = (over: Partial<KeyMomentsInput> = {}) =>
  keyMoments({
    t: i18n.global.t as unknown as TranslateFn,
    incident: incidentOf(),
    events: [],
    triggers: [],
    page: null,
    teamNameFor: () => "Payments",
    nameOf: (email) => email.split("@")[0],
    untilOf: (us) => `until ${us}`,
    earliest: null,
    now: NOW,
    ...over,
  });
const lines = (moments: KeyMoment[]) =>
  moments.map(({ strong, text }) => [strong, text].filter(Boolean).join(" "));

describe("keyMoments", () => {
  it("tells a status update that names its next one", () => {
    const next = FIRST + 2 * HOUR;
    const update = event("status_update", 1, {
      user_id: "ana@x.io",
      message: "Rolling back.",
      next_update_at: next,
    });
    expect(lines(story({ events: [update] }))[0]).toContain("Status update");
  });

  it("tells the first firing, its page, each alert that joined, and now", () => {
    const moments = story({
      triggers: [
        firing("b", FIRST + 2 * HOUR),
        firing("a", FIRST + HOUR),
        firing("a", FIRST),
        firing("b", FIRST + 3 * HOUR),
      ],
      page: pageOf(),
    });
    expect(lines(moments)).toEqual([
      "First firing of alert a. Paged Payments.",
      "alert b joined.",
      "Now",
    ]);
    expect(moments.map((moment) => moment.at)).toEqual([FIRST, FIRST + 2 * HOUR, NOW]);
  });

  it.each([
    [{ acked_by: "ana@o2.ai" }, "Paged Payments, acknowledged by ana."],
    [{ exhausted_at: NOW }, "Paged Payments, nobody answered."],
  ])("says what came of the page: %o", (page, words) => {
    const [first] = story({ triggers: [firing("a", FIRST)], page: pageOf(page) });
    expect(first.text).toContain(words);
  });

  it("puts the earliest signal before the first firing, with how long before", () => {
    const [first] = story({
      triggers: [firing("a", FIRST)],
      earliest: change("BackOff", FIRST - 2 * HOUR, { object: "ledger-1" }),
    });
    expect(lines([first])[0]).toMatch(/^Earliest signal BackOff on ledger-1, 2 h/);
  });

  it("keeps what people and the AI did, and leaves routine lines to Activity", () => {
    const moments = story({
      triggers: [firing("a", FIRST)],
      events: [
        event("Created", 0),
        event("Alert", 0, { alert_id: "a", alert_name: "alert a", count: 1 }),
        event("Comment", 1, { user_id: "ana@o2.ai", comment: "looking" }),
        event("Acknowledged", 2, { user_id: "ana@o2.ai" }),
        event("ai_analysis_begin", 3),
        event("ai_analysis_complete", 4),
      ],
    });
    const text = lines(moments).join("\n");
    expect(moments).toHaveLength(4);
    expect(text).toContain("ana");
    expect(text).not.toContain("looking");
  });

  it("still says how it began when it has no firings, and does not say Now once resolved", () => {
    const moments = story({
      incident: incidentOf({ status: "resolved" }),
      events: [event("Created", 0), event("Resolved", 5, { user_id: "ana@o2.ai" })],
    });
    expect(moments).toHaveLength(2);
    expect(moments.some((moment) => moment.key === "now")).toBe(false);
  });
});

describe("foldMoments", () => {
  const many = (count: number): KeyMoment[] =>
    Array.from({ length: count }, (_, i) => ({
      key: `${i}`,
      at: i,
      icon: "circle",
      tone: "neutral",
      text: raw(""),
    }));

  it("keeps the beginning and the end of a long story and counts the rest", () => {
    const folded = foldMoments(many(30));
    expect(folded.head).toHaveLength(4);
    expect(folded.tail.map((moment) => moment.key).pop()).toBe("29");
    expect(folded.hidden).toBe(18);
    // Hiding one line to print a line about it would save nothing.
    expect(foldMoments(many(13))).toMatchObject({ hidden: 0, tail: [] });
  });
});
