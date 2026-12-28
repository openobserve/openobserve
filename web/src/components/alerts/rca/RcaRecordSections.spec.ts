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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

vi.mock("vue-router", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { rcaRunSummary } from "@/test/unit/fixtures/rcaThread";
import RcaRecordSections from "./RcaRecordSections.vue";

const IDS = ["rca-evidence-list", "rca-hypotheses", "rca-what-happened", "rca-blind-spots"];

interface SectionsApi {
  openEvidence: (number: number) => Promise<void>;
  showPart: (part: "evidence" | "hypotheses" | "events" | "blind-spots") => void;
}

describe("RcaRecordSections", () => {
  let wrapper: VueWrapper;
  const mountSections = (props: Record<string, unknown> = {}) => {
    wrapper = mount(RcaRecordSections, {
      props: {
        record: rcaRunSummary(),
        org: "default",
        live: false,
        withEvents: true,
        timezone: "UTC",
        firings: [],
        pending: new Map<string, string>(),
        ...props,
      },
      global: { plugins: [i18n, store] },
      attachTo: document.body,
    });
    return wrapper.vm as unknown as SectionsApi;
  };
  const order = () =>
    wrapper
      .findAll("[data-test]")
      .map((el) => el.attributes("data-test") ?? "")
      .filter((id) => IDS.includes(id));

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => wrapper.unmount());

  it("leads with evidence on the incident page and with the story in the assistant", () => {
    mountSections({ boxed: true });
    expect(order()).toEqual(IDS);
    wrapper.unmount();

    mountSections();
    expect(order()).toEqual([
      "rca-what-happened",
      "rca-hypotheses",
      "rca-evidence-list",
      "rca-blind-spots",
    ]);
  });

  it("leaves the timeline out of a run that has none to tell", () => {
    mountSections({ boxed: true, withEvents: false });
    expect(order()).not.toContain("rca-what-happened");
  });

  it("a jump scrolls to the part and moves focus there", () => {
    const sections = mountSections({ boxed: true });
    sections.showPart("hypotheses");
    expect(document.activeElement).toBe(wrapper.get('[data-test="rca-hypotheses"]').element);
    sections.showPart("blind-spots");
    expect(document.activeElement).toBe(wrapper.get('[data-test="rca-blind-spots"]').element);
  });

  it("opens one evidence entry by its number", async () => {
    const [entry] = rcaRunSummary().evidence;
    await mountSections({ boxed: true }).openEvidence(entry.number);
    await flushPromises();
    expect(
      wrapper.find(`[data-number="${entry.number}"] [data-test="rca-evidence-card"]`).exists(),
    ).toBe(true);
  });
});
