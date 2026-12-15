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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";

import config from "@/aws-exports";
import i18n from "@/locales";
import { lockedMessage } from "@/utils/enterpriseFeatures";

import EnterpriseFeatureLocked from "./EnterpriseFeatureLocked.vue";

const routeState = vi.hoisted(() => ({ query: {} as Record<string, string> }));
vi.mock("vue-router", () => ({ useRoute: () => routeState }));

const mountPage = (zoConfig: Record<string, unknown> = {}) =>
  mount(EnterpriseFeatureLocked, {
    global: {
      plugins: [i18n, createStore({ state: { zoConfig } })],
      stubs: {
        OPageLayout: { template: "<div><slot /></div>" },
        OEmptyState: {
          props: ["description"],
          template: '<p data-test="description">{{ description }}</p>',
        },
      },
    },
  });

describe("EnterpriseFeatureLocked", () => {
  const edition = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };
  beforeEach(() => {
    routeState.query = { feature: "oncall" };
  });
  afterEach(() => Object.assign(config, edition));

  it("falls back to the feature's own message when the build hides it", () => {
    config.isEnterprise = "false";
    config.isCloud = "false";
    const text = mountPage().get('[data-test="description"]').text();
    expect(text).not.toBe("");
    expect(text).toBe(String(lockedMessage("oncall")));
  });

  it("falls back to the feature's own message when the edition allows it", () => {
    config.isEnterprise = "true";
    expect(mountPage().get('[data-test="description"]').text()).toBe(
      String(lockedMessage("oncall")),
    );
  });

  it("shows the RBAC-disabled message, not the upgrade pitch, when only the admin toggle is off", () => {
    config.isEnterprise = "true";
    routeState.query = { feature: "rbac" };
    const text = mountPage({ rbac_enabled: false }).get('[data-test="description"]').text();
    expect(text).not.toBe(String(lockedMessage("rbac")));
  });
});
