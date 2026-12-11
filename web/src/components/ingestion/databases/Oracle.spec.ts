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

import { describe, it, expect, vi, afterEach } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import { createI18n } from "vue-i18n";
import { ref } from "vue";
import Oracle from "./Oracle.vue";
import oracleCard from "@/components/ingestion/setupCard/content/oracle";
import { getDataSourceCard } from "@/components/ingestion/setupCard/registry";
import { gt } from "@/types/i18n";

const mockEndpoint = ref({
  url: "https://test.openobserve.ai",
  host: "h",
  port: 443,
  protocol: "https",
  tls: true,
});
vi.mock("@/composables/useIngestion", () => ({
  default: vi.fn(() => ({ endpoint: mockEndpoint })),
}));
vi.mock("@/components/ingestion/setupCard/SetupCardRenderer.vue", () => ({
  default: {
    name: "SetupCardRenderer",
    props: ["content", "subs", "logoUrl", "logoUrlDark"],
    template: '<div data-test="rich-card-stub" />',
  },
}));
const mockStore = createStore({
  state: {
    selectedOrganization: { identifier: "test-org" },
    userInfo: { email: "t@e.com" },
    organizationData: { organizationPasscode: "pc" },
    theme: "light",
  },
});
const mockI18n = createI18n({ locale: "en", messages: { en: {} } });
const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "dGVzdEB0b2tlbg==" };

describe("oracleCard builder", () => {
  it("builds metadata and the hosting tabs", () => {
    const card = oracleCard(SUBS, gt);
    expect(card.provider.name).toBe("Oracle");
    expect(card.detect).toMatchObject({
      streamType: "metrics",
      match: "keyword",
      streamName: "oracledb",
    });
    expect(card.hostings!.map((h) => h.id)).toEqual([
      "self-hosted",
      "docker",
      "kubernetes",
      "rds",
      "autonomous",
    ]);
  });
  it("has a least-privilege user and an oracledb receiver config", () => {
    const card = oracleCard(SUBS, gt);
    const prepare = card.steps.find((s) => s.id === "prepare-rds")!;
    expect(prepare.variants!.find((v) => v.id === "sql-client")!.code!.raw).toContain(
      "CREATE USER {dbUser}",
    );
    const config = card.steps
      .find((s) => s.id === "configure")!
      .variants!.find((v) => v.id === "linux-amd64")!.code!.raw;
    expect(config).toContain("oracledb:");
    expect(config).not.toContain("password123");
    expect(config).toContain(`endpoint: ${SUBS.url}/api/${SUBS.org}`);
    expect(config).toContain(`Basic ${SUBS.token}`);
  });
});
describe("Oracle.vue", () => {
  let wrapper: VueWrapper<any>;
  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });
  it("renders the shared card", () => {
    expect(getDataSourceCard("oracle", SUBS, gt)?.provider.name).toBe("Oracle");
    wrapper = mount(Oracle, { global: { plugins: [mockStore, mockI18n] } });
    expect(wrapper.findComponent({ name: "SetupCardRenderer" }).exists()).toBe(true);
  });
});
