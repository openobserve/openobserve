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
import { computed } from "vue";

import type { StepFacts } from "@/composables/assistant/pure";
import { raw } from "@/types/i18n";

import AssistantClaimMark from "./AssistantClaimMark.vue";
import { claimSourcesKey, type ClaimSource } from "./evidenceText";

const SOURCE: ClaimSource = {
  n: 1,
  id: "answer-source-1",
  step: { callId: "call_3" } as StepFacts,
  title: raw("Queried checkout · 10:04–11:03 UTC"),
};

const mountMark = (props: Record<string, unknown>, sources = [SOURCE]) =>
  mount(AssistantClaimMark, {
    props,
    attachTo: document.body,
    global: {
      provide: {
        [claimSourcesKey as symbol]: computed(
          () => new Map(sources.map((source) => [source.step.callId, source])),
        ),
      },
    },
  });

describe("AssistantClaimMark", () => {
  afterEach(() => (document.body.innerHTML = ""));

  it("is a superscript link to its source, named by the source", () => {
    const wrapper = mountMark({ n: 1, callId: "call_3" });
    const mark = wrapper.get('[data-test="assistant-claim-1"]');
    expect(mark.element.tagName).toBe("A");
    expect(mark.element.parentElement?.tagName).toBe("SUP");
    expect(mark.text()).toBe("1");
    expect(mark.attributes("href")).toBe("#answer-source-1");
    expect(mark.attributes("aria-label")).toBe("Source 1: Queried checkout · 10:04–11:03 UTC");
    expect(mark.attributes("data-call-id")).toBe("call_3");
  });

  it("moves focus to its source in place, ringing it, without changing the URL", async () => {
    const item = document.createElement("li");
    item.id = "answer-source-1";
    item.tabIndex = -1;
    document.body.appendChild(item);
    const before = window.location.href;
    const wrapper = mountMark({ n: 1, callId: "call_3" });
    await wrapper.get('[data-test="assistant-claim-1"]').trigger("click");
    expect(document.activeElement).toBe(item);
    expect(item.classList.contains("ring-2")).toBe(true);
    expect(window.location.href).toBe(before);
  });

  it("reads a collapsed run as one range of sources", () => {
    const wrapper = mountMark({ n: 1, to: 3, callId: "call_3" });
    const mark = wrapper.get('[data-test="assistant-claim-1"]');
    expect(mark.text()).toBe("1–3");
    expect(mark.attributes("aria-label")).toBe("Sources 1 to 3");
  });

  it("leaves a citation with no source as a plain, hidden number: no link and no Tab stop", () => {
    const wrapper = mountMark({ n: 2, callId: "gone" });
    const mark = wrapper.get('[data-test="assistant-claim-2"]');
    expect(mark.element.tagName).toBe("SUP");
    expect(mark.find("a").exists()).toBe(false);
    expect(mark.attributes("aria-hidden")).toBe("true");
    expect(mark.text()).toBe("2");
  });
});
