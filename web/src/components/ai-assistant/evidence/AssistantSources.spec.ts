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

import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";

import type { StepFacts } from "@/composables/assistant/pure";
import { raw } from "@/types/i18n";

import { fakeEvidence } from "../__tests__/fakeEvidence";
import { fakeRouter } from "../__tests__/fakeAssistant";
import AssistantSources from "./AssistantSources.vue";
import type { ClaimSource } from "./evidenceText";

const FROM = Date.UTC(2026, 9, 14, 8, 13);
const TO = FROM + 3_600_000;

const queryStep = {
  callId: "call_3",
  kind: "query",
  state: "done",
  query: {
    language: "sql",
    text: 'SELECT count(*)\n  FROM "checkout"',
    stream: "checkout",
    from: FROM,
    to: TO,
    org: "default",
  },
} as StepFacts;

const sources: ClaimSource[] = [
  { n: 1, id: "src-1", step: queryStep, title: raw("Queried checkout · 08:13–09:13 UTC") },
  {
    n: 3,
    id: "src-3",
    step: { callId: "call_1", kind: "stream_list", state: "done", query: null } as StepFacts,
    title: raw("Listed streams"),
  },
];

describe("AssistantSources", () => {
  afterEach(() => (document.body.innerHTML = ""));

  const mountSources = (newTab = false, open = true) => {
    const evidence = fakeEvidence();
    evidence.host.prefersNewTab.mockReturnValue(newTab);
    const wrapper = mount(AssistantSources, {
      props: { sources, turn: evidence.turn(), open },
      attachTo: document.body,
      global: {
        plugins: [fakeRouter([{ path: "/logs", name: "logs", component: { render: () => null } }])],
        provide: evidence.provide,
      },
    });
    return { wrapper, ...evidence };
  };

  it("starts closed, naming how many sources there are, and opens from its toggle", async () => {
    const { wrapper } = mountSources(false, false);
    const section = wrapper.get('[data-test="assistant-sources"]');
    expect(section.attributes("aria-label")).toBe("Sources");
    expect(section.findAll("ol > li")).toHaveLength(0);
    const toggle = section.get("button");
    expect(toggle.text()).toBe("Sources (2)");
    await toggle.trigger("click");
    expect(wrapper.emitted("update:open")?.at(-1)).toEqual([true]);
  });

  it("is a named, numbered list whose items keep their citation numbers and ids", () => {
    const { wrapper } = mountSources();
    const section = wrapper.get('[data-test="assistant-sources"]');
    expect(section.attributes("aria-label")).toBe("Sources");
    const items = section.findAll("ol > li");
    expect(items.map((item) => [item.attributes("value"), item.attributes("id")])).toEqual([
      ["1", "src-1"],
      ["3", "src-3"],
    ]);
    expect(items[0].attributes("tabindex")).toBe("-1");
  });

  it("shows what each source is, its SQL on one line, and Open in Logs over its own range", async () => {
    const { wrapper, host, sid } = mountSources();
    const first = wrapper.get('[data-test="assistant-source-1"]');
    expect(first.get('[data-test="assistant-source-title"]').text()).toBe(
      "Queried checkout · 08:13–09:13 UTC",
    );
    const sql = first.get('[data-test="assistant-source-query"]');
    expect(sql.text()).toBe('SELECT count(*) FROM "checkout"');
    expect(sql.classes()).toContain("truncate");
    const open = first.get('[data-test="assistant-source-open-1"]');
    expect(open.text()).toBe("Open in Logs");
    const params = new URLSearchParams(open.attributes("href")!.split("?")[1]);
    expect(params.get("from")).toBe(String(FROM * 1000));
    expect(params.get("to")).toBe(String(TO * 1000));
    await open.trigger("click");
    expect(host.dispatch).toHaveBeenCalledWith(sid, {
      kind: "open_in_explorer",
      query: queryStep.query,
      explorer: "logs",
    });
    const second = wrapper.get('[data-test="assistant-source-3"]');
    expect(second.find('[data-test="assistant-source-query"]').exists()).toBe(false);
    expect(second.find('[data-test="assistant-source-open-3"]').exists()).toBe(false);
  });

  it("names the new tab when Open goes to one", () => {
    const { wrapper } = mountSources(true);
    const open = wrapper.get('[data-test="assistant-source-open-1"]');
    expect(open.attributes("target")).toBe("_blank");
    expect(open.attributes("aria-label")).toBe("Open in Logs (opens in a new tab)");
  });
});
