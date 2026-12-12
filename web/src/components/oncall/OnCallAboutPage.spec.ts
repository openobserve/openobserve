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
import { describe, expect, it } from "vitest";

import OnCallAboutPage from "@/components/oncall/OnCallAboutPage.vue";
import i18n from "@/locales";
import type { SubjectType } from "@/ts/interfaces/oncall";

const stubs = {
  OCard: { name: "OCard", template: "<div><slot /></div>" },
  OCardSection: { name: "OCardSection", template: "<div><slot /></div>" },
  OButton: {
    name: "OButton",
    emits: ["click"],
    template: "<button @click=\"$emit('click')\"><slot /></button>",
  },
  OText: { name: "OText", template: "<span><slot /></span>" },
  ODescriptionList: { name: "ODescriptionList", template: "<dl><slot /></dl>" },
  ODescriptionItem: {
    name: "ODescriptionItem",
    props: ["label"],
    template: "<div><dt>{{ label }}</dt><dd><slot /></dd></div>",
  },
  RouterLink: { name: "RouterLink", props: ["to"], template: "<a><slot /></a>" },
  ODimensionChip: {
    name: "ODimensionChip",
    props: ["dimKey", "keyLabel", "value"],
    template: `<span>{{ keyLabel ?? dimKey }}={{ value }}</span>`,
  },
};

function render(props: Record<string, unknown> = {}) {
  return mount(OnCallAboutPage, {
    props: {
      orgId: "default",
      teamId: "team_1",
      teamName: "Gateway",
      subjectType: "alert" as SubjectType,
      sourceId: "al_ckt",
      ...props,
    },
    global: { plugins: [i18n], stubs },
  });
}

describe("OnCallAboutPage", () => {
  /// "Why did this page me" was answerable only by scrolling the timeline,
  /// which is not where somebody asks it. A sentence with no recognisable "routed
  /// to <id>" opening (and no separate id to fall back to) prints verbatim
  /// rather than a half-parsed guess.
  it("states why this team was picked", () => {
    const wrapper = render({ routingReason: "matched ownership rule namespace = envoy" });
    expect(wrapper.find('[data-test="oncall-about-routing-reason"]').text()).toBe(
      "matched ownership rule namespace = envoy",
    );
  });

  /// Unrecognised wording still shows the record's team, linked by the record's own id.
  it("keeps just the team, linked by the record's id, from a routing sentence it doesn't recognise", () => {
    const wrapper = render({
      routingReason: "routed to Platform SRE as an impacted caller of the failing service",
      teamId: "tm_9",
      teamName: "Platform SRE",
    });

    const reason = wrapper.find('[data-test="oncall-about-routing-reason"]');
    expect(reason.text()).toBe("Platform SRE");
    expect(reason.text()).not.toContain("impacted caller");

    const link = wrapper
      .findAllComponents({ name: "RouterLink" })
      .find((c) => c.attributes("data-test") === "oncall-about-routing-id-link");
    expect(link?.props("to")).toEqual({
      name: "onCallTeamDetail",
      params: { teamId: "tm_9", tab: "overview" },
      query: { org_identifier: "default" },
    });
  });

  it("does not link a deleted team from an unrecognised routing sentence", () => {
    const wrapper = render({
      routingReason: "routed to Platform SRE as an impacted caller of the failing service",
      teamId: "tm_9",
      teamName: "tm_9",
      teamDeleted: true,
    });

    expect(wrapper.find('[data-test="oncall-about-routing-id-link"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-about-routing-reason"]').text()).toBe("Deleted team");
  });

  /// The winning rule was spelled as a path and the team as a ksuid — neither
  /// is read as prose. It now draws as the same key|value dimension chips the
  /// routing tab uses.
  it("draws the winning ownership rule as dimension chips", () => {
    const wrapper = render({
      routingReason: "routed to tm_9 by ownership rule k8s-cluster=introspection/service=search",
      teamName: "Gateway",
    });

    const reason = wrapper.find('[data-test="oncall-about-routing-reason"]');
    const chips = wrapper.find('[data-test="oncall-about-routing-dimensions"]').text();
    expect(chips).toContain("k8s-cluster=introspection");
    expect(chips).toContain("service=search");
    // The team is already the Team row below; repeating it here was the
    // noisiest thing on the card.
    expect(reason.text()).not.toContain("Gateway");
    expect(reason.text()).not.toContain("tm_9");
  });

  /// What routing passed over on the way is the half that answers "why not the
  /// team I expected", and the card used to drop it entirely.
  it("keeps the notes routing recorded before its decision behind a toggle", async () => {
    const wrapper = render({
      routingReason:
        "the alert names team `paymnets`, which names no team in this org; " +
        "routed to tm_9 by ownership rule service=search",
    });
    expect(wrapper.find('[data-test="oncall-about-routing-note-0"]').exists()).toBe(false);

    await wrapper.find('[data-test="oncall-about-routing-notes-toggle"]').trigger("click");

    expect(wrapper.find('[data-test="oncall-about-routing-note-0"]').text()).toContain("paymnets");
  });

  it("draws the labels no ownership rule covered as chips", async () => {
    const wrapper = render({
      routingReason:
        "no ownership rule covers k8s_namespace=ingress, service.name=envoy; " +
        "routed to tm_9 by the alert's own setting",
    });
    const toggle = wrapper.find('[data-test="oncall-about-routing-notes-toggle"]');
    expect(toggle.text()).toBe("Labels (2)");

    await toggle.trigger("click");

    const chips = wrapper
      .find('[data-test="oncall-about-routing-note-labels"]')
      .findAll("span")
      .map((chip) => chip.text());
    expect(chips).toEqual(["k8s_namespace=ingress", "service.name=envoy"]);
  });

  it("shows a covers note whose value holds '=' as written, not as wrong chips", async () => {
    const wrapper = render({
      routingReason:
        "no ownership rule covers service=api, query=a=1, b=2; " +
        "routed to tm_9 by the alert's own setting",
    });
    const toggle = wrapper.find('[data-test="oncall-about-routing-notes-toggle"]');
    expect(toggle.text()).toBe("Details");

    await toggle.trigger("click");

    expect(wrapper.find('[data-test="oncall-about-routing-note-labels"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-about-routing-note-0"]').text()).toBe(
      "no ownership rule covers service=api, query=a=1, b=2",
    );
  });

  /// A mechanism with no rule behind it says so in words, not invented
  /// dimensions.
  it("says when the default team took it, without inventing a rule", () => {
    const wrapper = render({
      routingReason: "no ownership rule matched, so it went to the default team tm_9",
    });
    expect(wrapper.find('[data-test="oncall-about-routing-reason"]').text()).toContain(
      "default team",
    );
  });

  // No decision recorded leaves the row out rather than rendering an empty one.
  it("omits the routing row when no decision was recorded", () => {
    expect(render().find('[data-test="oncall-about-routing-reason"]').exists()).toBe(false);
  });

  /// An alert that names its own team was never routed: no rule was consulted
  /// and none could have changed the outcome. The row would be a label, a
  /// sentence saying nothing happened, and a link to rules that had no say.
  it("omits the routing row when the alert named the team itself", () => {
    const wrapper = render({ routingReason: "routed to tm_9 by the alert's own setting" });
    expect(wrapper.find('[data-test="oncall-about-routing-reason"]').exists()).toBe(false);
  });

  /// The id here IS the rule that woke somebody, and the trip to change it was
  /// a copy-paste into the alert list's search box. The editor lives on the
  /// list route behind `action=update` — `AlertDetail` navigates the same way.
  /// An unrouted page has no team to link to; a link with a null id throws in the router.
  it("says a page with no team is unrouted, without a link", () => {
    const wrapper = render({ teamId: null, teamName: "" });

    expect(wrapper.find('[data-test="oncall-about-team-link"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-about-team-none"]').text()).toBe("Unrouted");
  });

  it("says the team was deleted instead of linking to it", () => {
    const wrapper = render({ teamName: "team_1", teamDeleted: true });

    expect(wrapper.find('[data-test="oncall-about-team-link"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-about-team-deleted"]').text()).toBe("Deleted team");
  });

  it("opens the alert's editor from its id", () => {
    const link = render()
      .findAllComponents({ name: "RouterLink" })
      .find((c) => c.attributes("data-test") === "oncall-about-subject-link");

    expect(link?.props("to")).toEqual({
      name: "alertList",
      query: {
        org_identifier: "default",
        action: "update",
        alert_id: "al_ckt",
        folder: "default",
      },
    });
  });

  /// A subject that is itself the incident has no separate alert id to show —
  /// the row would just repeat the Incident row above under a misleading
  /// "Alert" label, so it is left out rather than shown unlinked.
  it("omits the subject row when the subject is the incident itself", () => {
    const wrapper = render({ subjectType: "incident" as SubjectType, sourceId: "sig_1" });
    expect(wrapper.find('[data-test="oncall-about-subject-link"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-about-subject-id"]').exists()).toBe(false);
  });

  it("links an incident once the page has been promoted into one", () => {
    expect(render().find('[data-test="oncall-about-incident-link"]').exists()).toBe(false);

    const wrapper = render({ incidentId: "inc_9" });
    const link = wrapper.find('[data-test="oncall-about-incident-link"]');
    expect(link.text()).toContain("inc_9");
    // The label lives in the row's own dt, the same shape the Incident
    // Details card uses — not repeated inside the value.
    expect(link.text()).not.toContain("Incident");
    expect(wrapper.text()).toContain("Incident");
  });

  it("names the incident by its title once it is known", () => {
    const link = render({ incidentId: "inc_9", incidentTitle: "Checkout outage" }).find(
      '[data-test="oncall-about-incident-link"]',
    );
    expect(link.text()).toContain("Checkout outage");
    expect(link.text()).not.toContain("inc_9");
  });

  /// While the title is on its way the row waits, so a raw id never flashes in first.
  it("skeletons the incident and team rows while their names load", () => {
    const wrapper = render({ incidentId: "inc_9", incidentLoading: true, teamName: "" });
    expect(wrapper.find('[data-test="oncall-about-incident-pending"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="oncall-about-incident-link"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-about-team-pending"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("inc_9");
  });

  /// The id is here to be pasted into a channel, so it keeps its copy control
  /// — the same boxed value + copy icon shape the Incident Details card uses,
  /// so an alert id and an incident id copy the same way.
  it("names and copies the subject id", () => {
    const wrapper = render();
    expect(wrapper.find('[data-test="oncall-about-subject-id"]').text()).toContain("al_ckt");
    expect(wrapper.text()).toContain("Alert ID");
    expect(wrapper.find('[data-test="oncall-about-copy-subject"]').exists()).toBe(true);
  });
});
