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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import IncidentLinksStrip from "./IncidentLinksStrip.vue";
import type { RelatedIncident } from "@/utils/incidents/incidentMap";

const push = vi.fn();
vi.mock("vue-router", () => ({ useRouter: () => ({ push }) }));
const build = vi.hoisted(() => ({ isEnterprise: "true", isCloud: "false" }));
vi.mock("@/aws-exports", () => ({ default: build }));

const related: RelatedIncident = {
  relation: "caused_by",
  incident: {
    id: "other",
    title: "High 5xx rate",
    status: "open",
    severity: "P2",
    service: "payments",
    first_alert_at: 1,
    last_alert_at: 2,
  },
  link: { from: "other", to: "me", kind: "likely_cause", path: [], updated_at: 1 },
};

const ONSET = 1_700_000_000_000_000;
const WINDOW_US = 15 * 60 * 1_000_000;

const mountStrip = (
  features: Record<string, string> = {},
  incident = { id: "me", status: "open", first_alert_at: ONSET },
) => {
  const store = {
    state: {
      selectedOrganization: { identifier: "default" },
      timezone: "UTC",
      zoConfig: { features },
    },
  };
  return mount(IncidentLinksStrip, {
    props: { incident, links: [related] },
    global: { plugins: [i18n], provide: { store }, mocks: { $store: store } },
  });
};

describe("IncidentLinksStrip", () => {
  beforeEach(() => {
    push.mockReset();
    build.isEnterprise = "true";
    build.isCloud = "false";
  });

  it("offers View on Incident Map, which opens the map on this incident", async () => {
    const wrapper = mountStrip();

    await wrapper.get('[data-test="incident-links-strip-open-map"]').trigger("click");

    expect(push).toHaveBeenCalledWith({
      name: "incidentMap",
      query: {
        org_identifier: "default",
        incident: "me",
        from: expect.any(String),
        to: expect.any(String),
      },
    });
  });

  it("carries a resolved incident's own window, so the map opens where the incident is", async () => {
    const wrapper = mountStrip({}, { id: "me", status: "resolved", first_alert_at: ONSET });

    await wrapper.get('[data-test="incident-links-strip-open-map"]').trigger("click");

    expect(push).toHaveBeenCalledWith({
      name: "incidentMap",
      query: {
        org_identifier: "default",
        incident: "me",
        from: String(ONSET),
        to: String(ONSET + WINDOW_US),
      },
    });
  });

  it("shows View on Incident Map while Traces is locked, since the map needs no traces", () => {
    const wrapper = mountStrip({ traces: "locked" });

    expect(wrapper.find('[data-test="incident-links-strip-open-map"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="incident-link-list-item-other"]').exists()).toBe(true);
  });

  it("hides View on Incident Map in a cloud build, which has no map route, but still lists the links", () => {
    build.isEnterprise = "false";
    build.isCloud = "true";
    const wrapper = mountStrip();

    expect(wrapper.find('[data-test="incident-links-strip-open-map"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="incident-link-list-item-other"]').exists()).toBe(true);
  });

  it("lets a long link title wrap inside the card instead of running past its edge", () => {
    const classes = mountStrip().get('[data-test="incident-link-list-item-other"]').classes();

    expect(classes).toEqual(expect.arrayContaining(["max-w-full", "min-w-0", "break-words"]));
    expect(classes).toContain("whitespace-normal!");
    expect(classes).toContain("h-auto!");
  });

  it("is not hidden by another feature's lock", () => {
    const wrapper = mountStrip({ logs: "locked" });

    expect(wrapper.find('[data-test="incident-links-strip-open-map"]').exists()).toBe(true);
  });
});
