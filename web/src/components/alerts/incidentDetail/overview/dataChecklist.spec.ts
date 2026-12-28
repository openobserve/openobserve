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
import { dataChecklist } from "./dataChecklist";
import { change, changesOf } from "./overview.fixtures";

type Input = Parameters<typeof dataChecklist>[1];

const check = (over: Partial<Input> = {}) =>
  Object.fromEntries(
    dataChecklist(i18n.global.t as unknown as TranslateFn, {
      correlation: undefined,
      changes: changesOf(),
      alerts: [],
      ...over,
    }).map((item) => [item.key, [item.state, item.text]]),
  );
const correlation = (state: string, data: unknown = null) =>
  ({ state, data }) as unknown as Input["correlation"];

describe("dataChecklist", () => {
  it("says not checked until the streams were read", () => {
    for (const input of [undefined, correlation("empty")])
      expect(check({ correlation: input }).logs).toEqual(["unknown", "Not checked"]);
  });

  it.each([
    ["loading", "Checking"],
    ["error", "Could not be read"],
    ["locked", "Not in your plan"],
  ])("does not turn %s into a no", (state, text) => {
    expect(check({ correlation: correlation(state) }).metrics).toEqual(["unknown", text]);
  });

  it("counts the streams that were found", () => {
    const data = { logStreams: [{}], metricStreams: [{}, {}], traceStreams: [] };
    expect(check({ correlation: correlation("ready", data) })).toMatchObject({
      logs: ["yes", "1 stream"],
      metrics: ["yes", "2 streams"],
      traces: ["no", "None found"],
    });
  });

  it("counts a quiet events stream as data, but no deploys as none", () => {
    expect(check({ changes: changesOf({ deploysState: "ready" }) })).toMatchObject({
      events: ["yes", "0 before the first firing"],
      deploys: ["no", "None found"],
    });
    const rows = [change("Deploy", 1, { source: "deploy" })];
    expect(
      check({ changes: changesOf({ eventsState: "none", deploysState: "ready", rows }) }),
    ).toMatchObject({
      events: ["no", "None found"],
      deploys: ["yes", "1 before the first firing"],
    });
    const refused = changesOf({ eventsState: "unavailable", deploysState: "unavailable" });
    expect(check({ changes: refused })).toMatchObject({
      events: ["unknown", "Not checked"],
      deploys: ["unknown", "Not checked"],
    });
    expect(check({ changes: changesOf({ eventsState: "failed" }) }).events[0]).toBe("unknown");
    expect(check({ changes: changesOf({ eventsState: "loading" }) }).events[0]).toBe("unknown");
  });

  it("names the alert with a runbook, or counts them", () => {
    const alert = (name: string) => ({ id: name, name, runbook_url: `https://wiki/${name}` });
    expect(check().runbook).toEqual(["no", "Not set"]);
    expect(check({ alerts: [alert("oom"), { name: "x" }] }).runbook).toEqual(["yes", "Set on oom"]);
    expect(check({ alerts: [alert("a"), alert("b")] }).runbook).toEqual(["yes", "Set on 2 alerts"]);
  });
});
