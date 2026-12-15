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

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import LicenseDeniedState from "./LicenseDeniedState.vue";
import { usageBlockEnd } from "@/utils/featureGate";

const textFor = (locks: Record<string, string>, extra: Record<string, unknown> = {}) => {
  const zoConfig = { feature_names: { traces: "Traces" }, feature_locks: locks, ...extra };
  return mount(LicenseDeniedState, {
    props: { features: ["traces"] },
    global: { plugins: [i18n, createStore({ state: () => ({ zoConfig }) })] },
  }).text();
};

describe("LicenseDeniedState", () => {
  it("sends a contract lock to the org's administrators", () => {
    expect(textFor({ traces: "contract" })).toContain(
      "Your contract does not include: Traces. Contact your administrators.",
    );
  });

  it("says until when a usage-limit lock lasts", () => {
    const until = (Date.now() + 9 * 3_600_000) * 1000;
    expect(
      textFor(
        { traces: "usage_limit" },
        { contract_usage_block: { meters: ["ingestion"], until } },
      ),
    ).toContain(
      `Paused until ${usageBlockEnd(until)} while this organization is over a usage limit`,
    );
  });
});
