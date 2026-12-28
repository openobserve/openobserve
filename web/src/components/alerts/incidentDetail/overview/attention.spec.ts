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
import { attentionOf, type AttentionInput } from "./attention";
import { onCallOf, pageOf } from "./overview.fixtures";

const silent = { id: "a", name: "a", destinations: [] };
const loud = { id: "b", name: "b", destinations: ["slack"] };
const team = { total: 2, reachable: 2 };

const ask = (over: Partial<AttentionInput> = {}) =>
  attentionOf({
    resolved: false,
    onCall: onCallOf({ response: pageOf() }),
    reach: team,
    firedAlertIds: ["a", "a"],
    alerts: [silent],
    ...over,
  });

describe("attentionOf", () => {
  it("says nobody is alerted only when on-call and every alert reach nobody", () => {
    expect(ask({ reach: { total: 0, reachable: 0 } })).toMatchObject({
      nobody: true,
      paging: "teamEmpty",
      teamId: "team-1",
      noDestination: [silent],
    });
    expect(ask({ reach: { total: 2, reachable: 0 } })).toMatchObject({
      nobody: true,
      paging: "teamUnreachable",
    });
    expect(ask({ onCall: onCallOf() })).toMatchObject({ nobody: true, paging: "notPaged" });
  });

  it("names an empty team without claiming that nobody is alerted when an alert notifies", () => {
    const shown = ask({
      reach: { total: 0, reachable: 0 },
      firedAlertIds: ["a", "b"],
      alerts: [silent, loud],
    });
    expect(shown).toMatchObject({ nobody: false, paging: "teamEmpty", noDestination: [] });
  });

  it.each(["off", "failed"] as const)(
    "states only the missing destinations while on-call is %s",
    (status) => {
      expect(ask({ onCall: onCallOf({ status }), reach: undefined })).toMatchObject({
        nobody: false,
        paging: null,
        noDestination: [silent],
      });
    },
  );

  it.each([
    ["resolved", { resolved: true }],
    ["on-call still loads", { onCall: onCallOf({ status: "loading" }) }],
    ["the team was paged and can be reached", {}],
    ["the team could not be checked", { reach: null }],
    [
      "someone acknowledged",
      {
        onCall: onCallOf({ response: pageOf({ acked_by: "a@o2.ai" }) }),
        reach: { total: 0, reachable: 0 },
      },
    ],
    [
      "nobody was paged but an alert notifies",
      { onCall: onCallOf(), alerts: [loud], firedAlertIds: ["b"] },
    ],
    [
      "an alert that fired is not one of the incident's own",
      { onCall: onCallOf({ status: "off" }), firedAlertIds: ["a", "external"] },
    ],
    [
      "the destinations were not sent",
      { onCall: onCallOf({ status: "off" }), alerts: [{ id: "a", name: "a" }] },
    ],
    ["nothing fired", { onCall: onCallOf({ status: "off" }), firedAlertIds: [] }],
  ] as [string, Partial<AttentionInput>][])("shows nothing when %s", (_name, over) => {
    expect(ask(over)).toBeNull();
  });

  it("says a page went unanswered once its ladder ran out", () => {
    const onCall = onCallOf({ response: pageOf({ exhausted_at: 1 }) });
    expect(ask({ onCall })).toMatchObject({ nobody: false, paging: "unanswered" });
  });
});
