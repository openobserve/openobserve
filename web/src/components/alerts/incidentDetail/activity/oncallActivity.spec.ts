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
import type { OnCallResponseEvent } from "@/ts/interfaces/oncall";
import type { TranslateFn } from "@/types/i18n";
import { onCallActivity, type OnCallActivityInput } from "./oncallActivity";

const t = i18n.global.t as unknown as TranslateFn;
const SECOND = 1_000_000;
const T0 = 1_796_000_000 * SECOND;

const event = (over: Partial<OnCallResponseEvent>): OnCallResponseEvent => ({
  kind: "page",
  at: T0,
  actor: "system",
  body: "paged ana@x.io",
  ...over,
});
const activity = (events: OnCallResponseEvent[], over: Partial<OnCallActivityInput> = {}) =>
  onCallActivity({
    t,
    pages: [{ response: { id: "r1", team_id: "t1" }, events }],
    teamNameFor: () => "Payments",
    nameOf: (email) => (email === "ana@x.io" ? "Ana Lee" : email),
    acknowledged: [],
    ...over,
  });

describe("onCallActivity", () => {
  it("shows a page that went out, with its team", () => {
    const [entry] = activity([event({})]);
    expect(entry).toMatchObject({ category: "paging", look: "card", title: "Page sent" });
    expect(entry.text).toMatch(/^Payments: /);
  });

  it.each([
    ["the transport lost it", { delivered: false }],
    ["it resolved to nobody", { body: "paged nobody: the team has no people" }],
  ])("says a page was not delivered when %s", (_why, over) => {
    expect(activity([event(over)])[0]).toMatchObject({
      tone: "critical",
      title: "Page not delivered",
    });
  });

  it("says that a lost page is still retried", () => {
    expect(activity([event({ delivered: false })])[0].details).toHaveLength(1);
    expect(activity([event({})])[0].details).toBeUndefined();
  });

  it("shows who acknowledged or handed off, and a ladder nobody answered", () => {
    const entries = activity([
      event({ kind: "ack", actor: "ana@x.io", body: "acknowledged" }),
      event({ kind: "handoff", actor: "ana@x.io", body: "handed off" }),
      event({ kind: "exhausted", body: "nobody acknowledged" }),
    ]);
    expect(entries.map(({ title, actor }) => [title, actor])).toEqual([
      ["Page acknowledged", "Ana Lee"],
      ["Page handed off", "Ana Lee"],
      ["Page not acknowledged", undefined],
    ]);
  });

  it("leaves out an acknowledgement the incident already lists", () => {
    const ack = event({ kind: "ack", actor: "ana@x.io", body: "acknowledged" });
    const near = [{ by: "ana@x.io", at: T0 + 2 * SECOND }];
    expect(activity([ack], { acknowledged: near })).toEqual([]);
    expect(activity([ack], { acknowledged: [{ by: "bo@x.io", at: T0 }] })).toHaveLength(1);
    expect(
      activity([ack], { acknowledged: [{ by: "ana@x.io", at: T0 + 3600 * SECOND }] }),
    ).toHaveLength(1);
  });

  it("leaves a page's inner log to its own page", () => {
    expect(activity([event({ kind: "sys", body: "ladder started" })])).toEqual([]);
  });
});
