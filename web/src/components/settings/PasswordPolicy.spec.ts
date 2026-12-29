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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";

import i18n from "@/locales";
import type { PasswordPolicy as PasswordPolicyType } from "@/services/passwordPolicy";

import PasswordPolicy from "./PasswordPolicy.vue";
import {
  buildPolicyPayload,
  countPolicyChanges,
  INITIAL_POLICY,
  lockoutLadder,
  policyDefaults,
} from "./PasswordPolicy.schema";

vi.mock("@/services/passwordPolicy", () => ({
  default: {
    getPolicy: vi.fn(),
    updatePolicy: vi.fn(),
    getComplexity: vi.fn(),
  },
}));

const confirmMock = vi.fn();
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
}));

const toastMock = vi.fn();
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}));

import passwordPolicyService from "@/services/passwordPolicy";
import { confirmLeave } from "@/lib/forms/SaveBar/useLeaveGuard";

// Every non-complexity feature configured: the values a complexity-only edit must carry back untouched.
const CONFIGURED_POLICY: PasswordPolicyType = {
  min_length: 10,
  max_length: 64,
  require_uppercase: true,
  require_lowercase: false,
  require_digit: false,
  require_special: false,
  special_char_set: "",
  rotation_days: 90,
  rotation_warning_days: 7,
  history_count: 5,
  history_max_retained: 30,
  lockout: {
    threshold: 5,
    bucket_size: 3,
    start_secs: 120,
    max_secs: 7200,
    backoff: "linear",
  },
  cookie_max_age_secs: 0,
  apply_to_root: false,
};

const store = createStore({
  state: {
    zoConfig: { meta_org: "_meta" },
    selectedOrganization: { identifier: "_meta" },
  },
});

// Tracked so every mount is torn down: a leftover component writes into the mocks the next case asserts on.
let wrappers: any[] = [];

const mountPage = () => {
  const wrapper = mount(PasswordPolicy, {
    global: {
      plugins: [i18n, store],
      stubs: { teleport: true },
    },
  });
  wrappers.push(wrapper);
  return wrapper;
};

// Drives the real form rather than the handler, so field coercion and the OForm submit path are covered.
const editField = async (wrapper: any, row: string, value: string) => {
  const input = wrapper.find(`[data-test="settings-password-policy-${row}"] input`);
  await input.setValue(value);
  await flushPromises();
};
const editMinLength = (wrapper: any, value: string) => editField(wrapper, "min-length", value);
const lockoutControl = (wrapper: any, row: string, selector: string) =>
  wrapper.find(`[data-test="settings-password-policy-lockout-${row}"] ${selector}`);
const rowError = (wrapper: any, row: string) =>
  wrapper.find(`[data-test="settings-password-policy-${row}"] [role="alert"]`);

// A DOM `trigger("submit")` returns before the awaited onSubmit settles, so the assertions would race it.
const submit = async (wrapper: any) => {
  await wrapper.vm.form.handleSubmit();
  await flushPromises();
};

describe("PasswordPolicy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    confirmMock.mockResolvedValue(true);
    (passwordPolicyService.getPolicy as any).mockResolvedValue({ data: CONFIGURED_POLICY });
    (passwordPolicyService.updatePolicy as any).mockResolvedValue({
      data: { policy: CONFIGURED_POLICY, users_flagged: 0 },
    });
  });

  afterEach(() => {
    wrappers.forEach((wrapper) => wrapper.unmount());
    wrappers = [];
  });

  it("reads the policy from the meta org", async () => {
    mountPage();
    await flushPromises();

    expect(passwordPolicyService.getPolicy).toHaveBeenCalledWith("_meta");
  });

  it("does not read the policy from the meta org while another org is selected", async () => {
    store.state.selectedOrganization.identifier = "acme";
    try {
      mountPage();
      await flushPromises();

      expect(passwordPolicyService.getPolicy).not.toHaveBeenCalled();
    } finally {
      store.state.selectedOrganization.identifier = "_meta";
    }
  });

  it("reads the policy once a cold load settles on the meta org", async () => {
    store.state.selectedOrganization.identifier = "";
    try {
      mountPage();
      await flushPromises();
      expect(passwordPolicyService.getPolicy).not.toHaveBeenCalled();

      store.state.selectedOrganization.identifier = "_meta";
      await flushPromises();

      expect(passwordPolicyService.getPolicy).toHaveBeenCalledWith("_meta");
    } finally {
      store.state.selectedOrganization.identifier = "_meta";
    }
  });

  it("renders the complexity form once the policy loads", async () => {
    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.find('[data-test="settings-password-policy-min-length"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="settings-password-policy-save-btn"]').exists()).toBe(true);
  });

  it("renders the not-admin empty state on a plain 403, with no form", async () => {
    (passwordPolicyService.getPolicy as any).mockRejectedValue({
      response: { status: 403, data: { message: "nope" } },
    });

    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.find('[data-test="password-policy-not-admin-empty-state"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="settings-password-policy-save-btn"]').exists()).toBe(false);
  });

  it("renders a retry-able error state for any other failure", async () => {
    (passwordPolicyService.getPolicy as any).mockRejectedValue({ response: { status: 500 } });

    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.find('[data-test="password-policy-load-error-empty-state"]').exists()).toBe(
      true,
    );
  });

  it("keeps Save disabled until something changes", async () => {
    const wrapper = mountPage();
    await flushPromises();

    const save = wrapper.find('[data-test="settings-password-policy-save-btn"]');
    expect(save.attributes("disabled")).toBeDefined();
  });

  it("confirms before writing and makes no request when cancelled", async () => {
    const wrapper = mountPage();
    await flushPromises();

    await editMinLength(wrapper, "16");
    confirmMock.mockResolvedValue(false);
    await submit(wrapper);
    await flushPromises();

    expect(confirmMock).toHaveBeenCalled();
    expect(passwordPolicyService.updatePolicy).not.toHaveBeenCalled();
  });

  it("a Discard confirmed on leaving while the save is open stays discarded when the save lands; a later edit stays unsaved", async () => {
    let finish = () => {};
    (passwordPolicyService.updatePolicy as any).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              data: { policy: { ...CONFIGURED_POLICY, min_length: 12 }, users_flagged: 0 },
            });
        }),
    );
    const wrapper = mountPage();
    await flushPromises();

    await editMinLength(wrapper, "12");
    const saving = wrapper.vm.form.handleSubmit();
    await vi.waitFor(() => expect(passwordPolicyService.updatePolicy).toHaveBeenCalled());
    expect(await confirmLeave()).toBe(true);
    await editField(wrapper, "max-length", "70");
    finish();
    await saving;
    await flushPromises();

    const input = wrapper.find('[data-test="settings-password-policy-min-length"] input');
    const later = wrapper.find('[data-test="settings-password-policy-max-length"] input');
    expect((input.element as HTMLInputElement).value).toBe("12");
    expect((later.element as HTMLInputElement).value).toBe("70");
    expect(wrapper.findComponent({ name: "OSaveBar" }).props("changeCount")).toBe(1);
  });

  it("posts a body that still carries rotation, reuse and lockout from the GET", async () => {
    const wrapper = mountPage();
    await flushPromises();

    await editMinLength(wrapper, "16");
    await submit(wrapper);

    const [, body] = (passwordPolicyService.updatePolicy as any).mock.calls[0];

    // The edited half.
    expect(body.min_length).toBe(16);
    // The half this page never shows — a PUT that dropped these would reset them server-side.
    expect(body.rotation_days).toBe(90);
    expect(body.rotation_warning_days).toBe(7);
    expect(body.history_count).toBe(5);
    expect(body.history_max_retained).toBe(30);
    expect(body.lockout).toEqual(CONFIGURED_POLICY.lockout);
  });

  it("reports the server's flagged count, not a locally predicted one", async () => {
    (passwordPolicyService.updatePolicy as any).mockResolvedValue({
      data: { policy: CONFIGURED_POLICY, users_flagged: 12 },
    });

    const wrapper = mountPage();
    await flushPromises();
    await editMinLength(wrapper, "16");
    await submit(wrapper);

    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "success", message: expect.stringContaining("12") }),
    );
  });

  it("writes every card's edits in one PUT, with lockout nested", async () => {
    const wrapper = mountPage();
    await flushPromises();

    await editField(wrapper, "rotation-days", "30");
    await editField(wrapper, "history-count", "8");
    await editField(wrapper, "lockout-start-secs", "300");
    await editField(wrapper, "cookie-max-age", "3600");
    await submit(wrapper);

    const [, body] = (passwordPolicyService.updatePolicy as any).mock.calls[0];
    expect(body.rotation_days).toBe(30);
    expect(body.history_count).toBe(8);
    expect(body.lockout).toEqual({ ...CONFIGURED_POLICY.lockout, start_secs: 300 });
    expect(body.cookie_max_age_secs).toBe(3600);
  });

  it.each([
    ["rotation-warning-days", "91"],
    ["history-max-retained", "4"],
    ["lockout-start-secs", "7201"],
  ])("refuses the cross-field rule on %s", async (row, value) => {
    const wrapper = mountPage();
    await flushPromises();

    await editField(wrapper, row, value);
    await submit(wrapper);

    expect(passwordPolicyService.updatePolicy).not.toHaveBeenCalled();
    expect(wrapper.vm.form.state.isValid).toBe(false);
  });

  it("accepts a warning window equal to the rotation period", async () => {
    const wrapper = mountPage();
    await flushPromises();

    await editField(wrapper, "rotation-warning-days", "90");
    await submit(wrapper);

    expect(passwordPolicyService.updatePolicy).toHaveBeenCalled();
  });

  it("accepts start above max while lockout is off, since the durations are inert", async () => {
    const wrapper = mountPage();
    await flushPromises();

    await editField(wrapper, "lockout-threshold", "0");
    await editField(wrapper, "lockout-start-secs", "7201");
    await submit(wrapper);

    expect(passwordPolicyService.updatePolicy).toHaveBeenCalled();
  });

  it("disables every lockout control while the threshold is 0", async () => {
    const wrapper = mountPage();
    await flushPromises();

    const controls = () => [
      lockoutControl(wrapper, "bucket-size", "input"),
      lockoutControl(wrapper, "start-secs", "input"),
      lockoutControl(wrapper, "max-secs", "input"),
      lockoutControl(wrapper, "backoff", "button[role='combobox']"),
    ];
    expect(controls().map((c) => c.attributes("disabled"))).toEqual(Array(4).fill(undefined));

    await editField(wrapper, "lockout-threshold", "0");

    expect(controls().every((c) => c.attributes("disabled") !== undefined)).toBe(true);
    expect(lockoutControl(wrapper, "threshold", "input").attributes("disabled")).toBeUndefined();
    expect(wrapper.find('[data-test="settings-password-policy-lockout-preview"]').exists()).toBe(
      false,
    );
  });

  it("marks both length fields and prints one message, on the maximum row, once the field is left", async () => {
    const wrapper = mountPage();
    await flushPromises();

    await editField(wrapper, "max-length", "4");
    expect(rowError(wrapper, "max-length").exists()).toBe(false);

    await wrapper.find('[data-test="settings-password-policy-max-length"] input').trigger("blur");
    await flushPromises();

    expect(rowError(wrapper, "max-length").text()).toBe(
      "Must be 10 or more, to match the minimum length.",
    );
    expect(rowError(wrapper, "min-length").exists()).toBe(false);
    for (const row of ["min-length", "max-length"]) {
      const input = wrapper.find(`[data-test="settings-password-policy-${row}"] input`);
      expect(input.attributes("aria-invalid")).toBe("true");
    }
    const bar = wrapper.find('[data-test="settings-password-policy-save-bar"]');
    expect(bar.attributes("data-state")).toBe("invalid");
    expect(bar.find('[data-test="settings-password-policy-save-bar-fix"]').text()).toBe(
      "Fix 1 field",
    );
  });

  it.each([
    ["0", true],
    ["14", true],
    ["129", true],
    ["15", false],
    ["128", false],
  ])("max length %s against min 15 shows the error: %s", async (value, hasError) => {
    const wrapper = mountPage();
    await flushPromises();

    await editMinLength(wrapper, "15");
    await editField(wrapper, "max-length", value);
    await submit(wrapper);

    expect(rowError(wrapper, "max-length").exists()).toBe(hasError);
  });

  it("uses one card for session and enforcement", async () => {
    const wrapper = mountPage();
    await flushPromises();

    expect(wrapper.findAll("h2").map((n) => n.text())).toEqual([
      "Complexity",
      "Rotation",
      "Reuse prevention",
      "Account lockout",
      "Session and enforcement",
    ]);
  });

  it("returns the root switch to off when the acknowledgement is dismissed", async () => {
    const wrapper = mountPage();
    await flushPromises();

    await wrapper
      .find('[data-test="settings-password-policy-apply-to-root"] button[role="switch"]')
      .trigger("click");
    await flushPromises();
    expect(wrapper.vm.form.state.values.apply_to_root).toBe(true);
    expect(wrapper.vm.rootDialogOpen).toBe(true);

    wrapper.vm.cancelApplyToRoot();
    await flushPromises();

    expect(wrapper.vm.form.state.values.apply_to_root).toBe(false);
    expect(wrapper.find('[data-test="settings-password-policy-root-warning"]').exists()).toBe(
      false,
    );
  });
});

describe("INITIAL_POLICY", () => {
  it("is the server's own default policy, field for field", () => {
    expect(INITIAL_POLICY).toEqual({
      min_length: 8,
      max_length: 0,
      require_uppercase: false,
      require_lowercase: false,
      require_digit: false,
      require_special: false,
      special_char_set: "",
      rotation_days: 0,
      rotation_warning_days: 7,
      history_count: 0,
      history_max_retained: 30,
      lockout: {
        threshold: 0,
        bucket_size: 0,
        start_secs: 60,
        max_secs: 3600,
        backoff: "exponential",
      },
      cookie_max_age_secs: 0,
      apply_to_root: false,
    });
  });
});

describe("countPolicyChanges", () => {
  const form = () => policyDefaults(CONFIGURED_POLICY);

  it.each([
    ["nothing edited", {}, 0],
    ["a number retyped as the same digits", { min_length: "10" }, 0],
    ["one number and one nested lockout value", { min_length: "12", lockout: { threshold: 6 } }, 2],
    ["a special set typed while its switch is off", { special_char_set: "!?" }, 0],
    ["the switch turned on with a set", { require_special: true, special_char_set: "!?" }, 2],
  ])("%s", (_name, edit: any, expected) => {
    const values = { ...form(), ...edit, lockout: { ...form().lockout, ...edit.lockout } };
    expect(countPolicyChanges(CONFIGURED_POLICY, values)).toBe(expected);
  });
});

describe("lockoutLadder", () => {
  it("doubles per level and stops at the ceiling", () => {
    expect(
      lockoutLadder({
        threshold: 5,
        bucket_size: 3,
        start_secs: 60,
        max_secs: 600,
        backoff: "exponential",
      }),
    ).toEqual([60, 120, 240, 480, 600]);
  });

  it("grows linearly and caps the entry count", () => {
    expect(
      lockoutLadder({
        threshold: 5,
        bucket_size: 0,
        start_secs: 60,
        max_secs: 3600,
        backoff: "linear",
      }),
    ).toEqual([60, 120, 180, 240, 300, 360]);
  });
});

describe("buildPolicyPayload", () => {
  it("trims the special set and keeps the unedited fields", () => {
    const payload = buildPolicyPayload(CONFIGURED_POLICY, {
      ...policyDefaults(CONFIGURED_POLICY),
      min_length: 20,
      max_length: 0,
      require_uppercase: false,
      require_lowercase: true,
      require_digit: true,
      require_special: true,
      special_char_set: " !@# ",
    });

    expect(payload).toEqual({
      ...CONFIGURED_POLICY,
      min_length: 20,
      max_length: 0,
      require_uppercase: false,
      require_lowercase: true,
      require_digit: true,
      require_special: true,
      special_char_set: "!@#",
    });
  });

  it("clears the special set when the requirement is off", () => {
    const payload = buildPolicyPayload(CONFIGURED_POLICY, {
      ...policyDefaults(CONFIGURED_POLICY),
      require_special: false,
      special_char_set: "!@#",
    });

    expect(payload.special_char_set).toBe("");
  });

  it("coerces numeric inputs, which arrive from the DOM as strings", () => {
    const payload = buildPolicyPayload(CONFIGURED_POLICY, {
      ...policyDefaults(CONFIGURED_POLICY),
      min_length: "12" as unknown as number,
      max_length: "40" as unknown as number,
    });

    expect(payload.min_length).toBe(12);
    expect(payload.max_length).toBe(40);
  });
});
