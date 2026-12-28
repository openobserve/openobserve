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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SecretPicker from "@/components/secrets/SecretPicker.vue";
import i18n from "@/locales";
import oncallService from "@/services/oncall";
import secrets from "@/services/secrets";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import TelephonyAccountDialog from "./TelephonyAccountDialog.vue";

vi.mock("@/aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/services/secrets", () => ({ default: { list: vi.fn(), create: vi.fn() } }));
vi.mock("@/services/oncall", () => ({
  default: { putTelephony: vi.fn() },
}));

const service = vi.mocked(oncallService);
const SID = "ACtestaccountsid000000000001";
const q = (id: string) =>
  document.querySelector<HTMLElement>(`[data-test="telephony-account-dialog-${id}"]`);

function render(): VueWrapper {
  return mount(TelephonyAccountDialog, {
    props: { open: true, mode: "connect", account: null },
    global: { plugins: [i18n, store, withQueryClient()] },
    attachTo: document.body,
  });
}

async function fillAndPick(wrapper: VueWrapper) {
  const form = (wrapper.vm as any).form;
  form.setFieldValue("account_sid", SID);
  form.setFieldValue("from_number", "+18335550100");
  wrapper.findComponent(SecretPicker).vm.$emit("pick", "twilio_token");
  await flushPromises();
  return form;
}

describe("TelephonyAccountDialog secret refs", () => {
  let wrapper: VueWrapper;

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    wrapper?.unmount();
    document.body.innerHTML = "";
  });

  it("offers the secret picker on the auth token, aimed at the telephony API", async () => {
    wrapper = render();
    await flushPromises();
    expect(q("token-picker-btn")).not.toBeNull();
    expect(wrapper.findComponent(SecretPicker).props("destinationUrl")).toBe(
      "https://api.twilio.com",
    );
  });

  it("saves a picked secret as a ref and shows it in clear text", async () => {
    service.putTelephony.mockResolvedValue({ data: {} } as never);
    vi.mocked(secrets.list).mockResolvedValue({
      data: { secrets: [{ name: "twilio_token" }] },
    } as never);
    wrapper = render();
    await flushPromises();
    const form = await fillAndPick(wrapper);
    await flushPromises();
    const field = q("token-field") as HTMLInputElement;
    expect(field.type).toBe("text");
    expect(document.body.textContent).toContain("Uses TWILIO_TOKEN.");

    await form.handleSubmit();
    await flushPromises();
    expect(service.putTelephony).toHaveBeenCalledWith({
      org_identifier: "default",
      data: expect.objectContaining({ auth_token: "{{secrets.TWILIO_TOKEN}}" }),
    });
  });

  it("keeps a refused ref on the form instead of closing it", async () => {
    service.putTelephony.mockRejectedValue({
      response: { status: 403, data: { secret_error: "use_denied" } },
    });
    wrapper = render();
    await flushPromises();
    const form = await fillAndPick(wrapper);
    await form.handleSubmit();
    await flushPromises();
    expect(wrapper.emitted("denied")).toBeUndefined();
    expect(q("refusal")?.textContent).toContain("permission to use a referenced secret");
  });
});
