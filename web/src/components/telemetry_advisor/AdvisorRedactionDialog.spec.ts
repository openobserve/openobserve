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

import { ref } from "vue";
import { flushPromises, mount as mountFull } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import OForm from "@/lib/forms/Form/OForm.vue";
import i18n from "@/locales";
import type { FindingView } from "@/services/telemetry_advisor";
import AdvisorRedactionDialog from "./AdvisorRedactionDialog.vue";
import { applyAtOf } from "./advisorRedaction";

const { configure } = vi.hoisted(() => ({ configure: vi.fn() }));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/telemetry_advisor.queries", () => ({
  configureRedactionMutation: () => ({ mutationFn: configure }),
}));

type Form = {
  setFieldValue: (name: string, value: unknown) => void;
  handleSubmit: () => Promise<void>;
};

const finding = (over: Partial<FindingView> = {}) =>
  ({
    stream_name: "crm",
    field: "email",
    pattern_name: "Email",
    pattern_id: "p1",
    pattern_regex: "a+",
    ...over,
  }) as FindingView;

const mount = (over: Partial<FindingView> = {}) =>
  mountFull(AdvisorRedactionDialog, {
    props: { open: true, finding: finding(over) },
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]],
      stubs: { ODialog: { template: "<div><slot /></div>" } },
    },
  });

const submit = async (wrapper: ReturnType<typeof mount>, detectAt?: string[]) => {
  const form = wrapper.getComponent(OForm).props("form") as unknown as Form;
  if (detectAt) form.setFieldValue("detectAt", detectAt);
  await form.handleSubmit();
  await flushPromises();
};

describe("AdvisorRedactionDialog", () => {
  afterEach(() => vi.clearAllMocks());

  it.each([
    [["AtSearch"], "AtSearch"],
    [["AtIngestion"], "AtIngestion"],
    [["AtIngestion", "AtSearch"], "Both"],
  ])("sends %j as %s", async (detectAt, applyAt) => {
    configure.mockResolvedValue(undefined);
    const wrapper = mount();
    await submit(wrapper, detectAt);
    expect(configure).toHaveBeenCalledOnce();
    expect(configure.mock.calls[0][0]).toMatchObject({ policy: "Redact", applyAt });
  });

  it("ticks Query by default", async () => {
    configure.mockResolvedValue(undefined);
    await submit(mount());
    expect(configure.mock.calls[0][0]).toMatchObject({ applyAt: "AtSearch" });
  });

  it("does not save when no box is ticked", async () => {
    await submit(mount(), []);
    expect(configure).not.toHaveBeenCalled();
  });

  it("shows the finding's evidence", () => {
    const evidence = "1750 of 1750 sampled values match Email";
    const wrapper = mount({ evidence });
    expect(wrapper.get('[data-test="telemetry-advisor-redaction-evidence"]').text()).toBe(evidence);
  });
});

describe("applyAtOf", () => {
  it("maps the ticked boxes to the stored moment", () => {
    expect(applyAtOf(["AtSearch"])).toBe("AtSearch");
    expect(applyAtOf(["AtIngestion", "AtSearch"])).toBe("Both");
  });
});
