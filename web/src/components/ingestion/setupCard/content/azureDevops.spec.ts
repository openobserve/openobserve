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

import { describe, it, expect } from "vitest";
import { gt } from "@/types/i18n";
import azureDevopsCard from "./azureDevops";
import { cicdTokenNote } from "./cicdShared";
import { getDataSourceCard } from "../registry";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };
const EVENTS = [
  ["tfs", "build.complete"],
  ["pipelines", "ms.vss-pipelines.run-state-changed-event"],
  ["pipelines", "ms.vss-pipelines.stage-state-changed-event"],
  ["pipelines", "ms.vss-pipelines.job-state-changed-event"],
  ["pipelines", "ms.vss-pipelinechecks-events.approval-pending"],
  ["pipelines", "ms.vss-pipelinechecks-events.approval-completed"],
  ["rm", "ms.azure-devops-release.deployment-completed-event"],
];
const card = () => azureDevopsCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;

describe("azureDevopsCard", () => {
  it("is registered under the azureDevops slug", () => {
    expect(getDataSourceCard("azureDevops", SUBS, gt)?.provider.id).toBe("azure-devops");
  });

  it("walks the subscription, the event list, the script and the verify step", () => {
    expect(card().steps.map((s) => s.id)).toEqual(["subscription", "events", "script", "verify"]);
    expect(step("subscription").note).toBe(cicdTokenNote(gt, SUBS));
    expect(step("verify").detectionAnchor).toBe(true);
    expect(step("script").collapsed).toBe(true);
  });

  it("checks the azure_devops_events logs stream", () => {
    expect(card().detect).toEqual({
      streamType: "logs",
      streamName: "azure_devops_events",
      filter: "_timestamp IS NOT NULL",
    });
    expect(step("verify").note).toContain("azure_devops_events");
  });

  it("gives the _json URL and the Authorization header, masked on screen", () => {
    const code = step("subscription").code!;
    expect(code.raw).toBe(
      "https://o2.example.com/api/acme/azure_devops_events/_json\nAuthorization: Basic dGVzdEB0b2tlbg==",
    );
    expect(code.masked).not.toContain("dGVzdEB0b2tlbg==");
  });

  it("lists the seven events with their IDs", () => {
    const list = step("events").code!.raw;
    for (const [, id] of EVENTS) expect(list).toContain(id);
    expect(list.split("\n")).toHaveLength(EVENTS.length);
  });

  it("scripts one subscription per event against the 7.1 Service Hooks API", () => {
    const script = step("script").code!.raw;
    expect(script).toContain("curl -sS --fail-with-body");
    expect(script).toContain(
      '"https://dev.azure.com/$ORG/_apis/hooks/subscriptions?api-version=7.1"',
    );
    expect(script).toContain('"consumerId": "webHooks"');
    expect(script).toContain('"consumerActionId": "httpRequest"');
    expect(script).toContain('"url": "https://o2.example.com/api/acme/azure_devops_events/_json"');
    expect(script).toContain('"httpHeaders": "Authorization: Basic dGVzdEB0b2tlbg=="');
    expect(script).toContain('"resourceDetailsToSend": ""');
    const loop = script.slice(script.indexOf("for event in"));
    expect([...loop.matchAll(/^ {2}([^\s;]+:[^\s;]+)/gm)].map((m) => m[1])).toEqual(
      EVENTS.map(([publisher, id]) => `${publisher}:${id}`),
    );
    expect(loop).toContain('echo "failed: $event" >&2; break');
    expect(step("script").code!.masked).not.toContain("dGVzdEB0b2tlbg==");
  });

  it("sends the request body as valid JSON for every event", () => {
    const body = step("script").code!.raw.match(/<<JSON\n([\s\S]*?)\nJSON/)![1];
    for (const [publisher, id] of EVENTS) {
      const json = JSON.parse(
        body
          .replace("$1", publisher)
          .replace("$2", id)
          .replace("$PROJECT_ID", "11bb11bb-cc22-dd33-ee44-55ff55ff55ff"),
      );
      expect(json.publisherId).toBe(publisher);
      expect(json.eventType).toBe(id);
      expect(json.publisherInputs.projectId).toBe("11bb11bb-cc22-dd33-ee44-55ff55ff55ff");
    }
  });

  it("names the per-project and Services-only caveats", () => {
    const note = step("events").note as string;
    expect(note).toContain("one project");
    expect(note).toContain("Azure DevOps Services");
  });
});
