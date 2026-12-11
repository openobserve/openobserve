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
import MongoDB from "./MongoDB.vue";
import mongodbCard from "@/components/ingestion/setupCard/content/mongodb";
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
    userInfo: { email: "test@example.com" },
    organizationData: { organizationPasscode: "pc" },
    theme: "light",
  },
});
const mockI18n = createI18n({ locale: "en", messages: { en: {} } });
const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "dGVzdEB0b2tlbg==" };

describe("mongodbCard builder", () => {
  it("builds metadata + step flow", () => {
    const card = mongodbCard(SUBS, gt);
    expect(card.provider.name).toBe("MongoDB");
    expect(card.detect).toMatchObject({
      streamType: "metrics",
      match: "keyword",
      streamName: "mongodb",
    });
    const selfHosted = card.steps
      .filter((s) => !s.hostings || s.hostings.includes("self-hosted"))
      .map((s) => s.id);
    expect(selfHosted).toEqual([
      "prepare",
      "topology",
      "slowms",
      "check",
      "quick-install",
      "install",
      "configure",
      "run",
      "run-service",
      "verify",
      "verify-slow-ops",
      "app-queries",
    ]);
  });

  it("offers mongosh and a GUI shell to create the user, on the Docker tab through docker exec", () => {
    const card = mongodbCard(SUBS, gt);
    const prepare = card.steps.find((s) => s.id === "prepare")!;
    expect(prepare.variants?.map((v) => v.id)).toEqual(["mongosh", "gui"]);
    const mongosh = prepare.variants!.find((v) => v.id === "mongosh")!.code;
    expect(mongosh.raw).toContain("mongosh");
    expect(mongosh.raw).toContain("--eval");
    expect(mongosh.raw).toContain("createUser");
    expect(prepare.variants!.every((v) => !!v.icon)).toBe(true);
    const docker = card.steps.find((s) => s.id === "prepare-docker")!;
    expect(docker.variants?.map((v) => v.id)).toEqual(["docker", "gui"]);
  });

  it("writes a mongodb receiver config with the org's exporter", () => {
    const configure = mongodbCard(SUBS, gt).steps.find((s) => s.id === "configure")!;
    expect(configure.inputs?.map((i) => i.id)).toEqual(["host"]);
    const config = configure.variants!.find((v) => v.id === "linux-amd64")!.code.raw;
    expect(config).toContain("mongodb:");
    expect(config).toContain("- endpoint: {members}");
    expect(config).toContain(`endpoint: ${SUBS.url}/api/${SUBS.org}`);
    expect(config).toContain(`Basic ${SUBS.token}`);
  });
});

describe("MongoDB.vue", () => {
  let wrapper: VueWrapper<any>;
  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });
  it("renders the shared card for the mongoDB slug", () => {
    expect(getDataSourceCard("mongoDB", SUBS, gt)?.provider.name).toBe("MongoDB");
    wrapper = mount(MongoDB, { global: { plugins: [mockStore, mockI18n] } });
    expect(wrapper.findComponent({ name: "SetupCardRenderer" }).exists()).toBe(true);
  });
});
