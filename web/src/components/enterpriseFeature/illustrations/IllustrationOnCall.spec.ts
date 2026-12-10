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
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import enLocale from "@/locales/languages/en-US.json";
import IllustrationOnCall from "./IllustrationOnCall.vue";

const copy = enLocale.enterpriseFeature.lockedPage.illustration.oncall;
const team = (id: string) => `[data-test="enterprise-feature-illustration-team-${id}"]`;
const tab = (id: string) => `[data-test="enterprise-feature-illustration-tab-${id}"]`;
const panel = (id: string) => `[data-test="enterprise-feature-illustration-panel-${id}"]`;
const rung = (index: number) => `[data-test="enterprise-feature-illustration-rung-${index}"]`;
const chip = (person: string, channel: string) =>
  `[data-test="enterprise-feature-illustration-chip-${person}-${channel}"]`;

function mountOnCall() {
  return mount(IllustrationOnCall, { global: { plugins: [i18n] } });
}

describe("IllustrationOnCall", () => {
  it("opens on the first team's escalation ladder", () => {
    const wrapper = mountOnCall();
    expect(wrapper.find(team("platform")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(tab("policy")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(panel("policy")).exists()).toBe(true);
    expect(wrapper.findAll("ol > li")).toHaveLength(4);
  });

  it("lists both teams with their member counts", () => {
    const options = mountOnCall().findAll('[data-test^="enterprise-feature-illustration-team-"]');
    expect(options).toHaveLength(2);
    expect(options[0]!.text()).toContain(copy.team.platform);
    expect(options[0]!.text()).toContain("4 members");
    expect(options[1]!.text()).toContain("3 members");
  });

  it("shows each rung with its delay, who it pages and the channels in the header", () => {
    const wrapper = mountOnCall();
    expect(wrapper.find(rung(0)).text()).toContain(copy.atOnce);
    expect(wrapper.find(rung(0)).text()).toContain(copy.person.mei);
    expect(wrapper.find(rung(0)).text()).toContain(copy.seat.primary);
    expect(wrapper.find(rung(1)).text()).toContain("After 5 min");
    expect(wrapper.find(rung(2)).text()).toContain(copy.wholeTeam);
    expect(wrapper.find(panel("policy")).text()).toContain(copy.endsLine);
    const labels = wrapper
      .findAll('[data-test^="enterprise-feature-illustration-channel-"]')
      .map((node) => node.attributes("aria-label"));
    expect(labels).toEqual([
      copy.channel.email,
      copy.channel.sms,
      copy.channel.voice,
      copy.channel.webhook,
    ]);
  });

  it("switches the ladder when another team is selected", async () => {
    const wrapper = mountOnCall();
    await wrapper.find(team("payments")).trigger("click");
    expect(wrapper.find(team("payments")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(rung(1)).text()).toContain("After 10 min");
    expect(wrapper.find(rung(0)).text()).toContain(copy.person.priya);
    expect(wrapper.find('[data-test="enterprise-feature-illustration-detail"]').text()).toContain(
      copy.team.payments,
    );
  });

  it("flags a whole-team step that includes someone nobody can reach", async () => {
    const wrapper = mountOnCall();
    const problem = (index: number) =>
      `[data-test="enterprise-feature-illustration-rung-problem-${index}"]`;
    expect(wrapper.find(problem(2)).exists()).toBe(false);
    await wrapper.find(team("payments")).trigger("click");
    expect(wrapper.find(problem(2)).text()).toBe("1 of 3 unreachable");
  });

  it("switches to the members tab and shows per-channel reachability", async () => {
    const wrapper = mountOnCall();
    await wrapper.find(tab("members")).trigger("click");
    expect(wrapper.find(tab("members")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(panel("members")).exists()).toBe(true);
    expect(wrapper.find(panel("policy")).exists()).toBe(false);
    expect(wrapper.findAll("ul > li")).toHaveLength(4);
    expect(wrapper.find(panel("members")).text()).toContain(copy.reachColumn);
    expect(
      wrapper.find(chip("mei", "sms")).find("svg, [role='img']").attributes("aria-label"),
    ).toBe(`${copy.channel.sms}: ${copy.delivers}`);
    expect(wrapper.find(chip("arjun", "slack")).find("[role='img']").attributes("aria-label")).toBe(
      `${copy.channel.slack}: ${copy.blocked.notLinked}`,
    );
  });

  it("names the worst blocked state under a person's chips", async () => {
    const wrapper = mountOnCall();
    await wrapper.find(tab("members")).trigger("click");
    expect(wrapper.find('[data-test="enterprise-feature-illustration-word-lena"]').text()).toBe(
      copy.word.noPhone,
    );
    expect(wrapper.find('[data-test="enterprise-feature-illustration-word-mei"]').exists()).toBe(
      false,
    );
    await wrapper.find(team("payments")).trigger("click");
    expect(wrapper.find('[data-test="enterprise-feature-illustration-word-diego"]').text()).toBe(
      copy.word.notVerified,
    );
    const sam = wrapper.find('[data-test="enterprise-feature-illustration-person-sam"]');
    expect(sam.text()).toContain(copy.unreachable);
    expect(sam.text()).toContain(copy.word.emailWontArrive);
  });

  it("marks who is on call now, and keeps the tab when the team changes", async () => {
    const wrapper = mountOnCall();
    await wrapper.find(tab("members")).trigger("click");
    await wrapper.find(team("payments")).trigger("click");
    expect(wrapper.find(panel("members")).exists()).toBe(true);
    expect(
      wrapper.find('[data-test="enterprise-feature-illustration-person-priya"]').text(),
    ).toContain(copy.onCallNow);
  });

  it("uses real buttons for every control so the keyboard can reach them", () => {
    const wrapper = mountOnCall();
    const controls = [team("platform"), team("payments"), tab("policy"), tab("members")];
    for (const selector of controls) {
      expect(wrapper.find(selector).element.tagName).toBe("BUTTON");
    }
  });
});
