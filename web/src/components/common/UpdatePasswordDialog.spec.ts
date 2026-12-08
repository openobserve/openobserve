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

import { resetPasswordComplexityCache } from "@/composables/usePasswordComplexity";
import { usePasswordReset } from "@/composables/usePasswordReset";
import i18n from "@/locales";

import UpdatePasswordDialog from "./UpdatePasswordDialog.vue";
import type { UpdatePasswordForm } from "./UpdatePasswordDialog.schema";

// Reka portals dialog content into <body>; rendered inline so the assertions can reach it.
// No answer is running, so the assistant lets the sign-out through without building its runtime.
vi.mock("@/composables/assistant", () => ({
  assistantLifecycle: { onSignOut: async () => "proceed" },
}));
vi.mock("reka-ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("reka-ui")>();
  return { ...actual, DialogPortal: actual.DialogContent };
});

vi.mock("@/aws-exports", () => ({
  default: { isEnterprise: "true", isCloud: "false" },
}));

vi.mock("@/services/passwordPolicy", () => ({
  default: { getComplexity: vi.fn(), getPolicy: vi.fn(), updatePolicy: vi.fn() },
}));

vi.mock("@/services/users", () => ({
  default: { update: vi.fn() },
}));

const toastMock = vi.fn();
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}));

vi.mock("@/utils/sessionServices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/sessionServices")>()),
  stopSessionServices: vi.fn(),
}));

const pushMock = vi.fn();
// Runs the global guards like vue-router does, so the shared sign-out flow can finish.
const routerGuards: ((to: { path: string }) => unknown)[] = [];
vi.mock("vue-router", () => ({
  useRouter: () => ({
    push: async (path: string) => {
      pushMock(path);
      for (const guard of [...routerGuards]) {
        // A guard returning false aborts the navigation, which push reports as a failure.
        if ((await guard({ path })) === false) return { type: "aborted" };
      }
      return undefined;
    },
    beforeEach: (guard: (to: { path: string }) => unknown) => {
      routerGuards.push(guard);
      return () => {
        if (routerGuards.includes(guard)) routerGuards.splice(routerGuards.indexOf(guard), 1);
      };
    },
  }),
}));

const invalidateLoginDataMock = vi.fn();
vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    invalidateLoginData: (...args: unknown[]) => invalidateLoginDataMock(...args),
    useLocalCurrentUser: vi.fn(),
    useLocalUserInfo: vi.fn(),
  };
});

import passwordPolicyService from "@/services/passwordPolicy";
import {
  cancelDraftSignOut,
  draftSignOutDiscardOnly,
  draftSignOutForced,
  resumeDraftSession,
} from "@/utils/drafts/draftSession";
import { stopSessionServices } from "@/utils/sessionServices";
import { readEditorDraft, writeEditorDraft } from "@/utils/drafts/editorDraftStore";

const realLocation = window.location;
import userService from "@/services/users";

const STRICT_COMPLEXITY = {
  min_length: 12,
  max_length: 64,
  require_uppercase: true,
  require_lowercase: true,
  require_digit: true,
  require_special: true,
  special_char_set: "",
};

const store = createStore({
  state: {
    userInfo: { email: "maya@acme.io" },
    selectedOrganization: { identifier: "acme" },
    zoConfig: { meta_org: "_meta" },
  },
  actions: { logout: vi.fn() },
});

let wrappers: any[] = [];

const mountDialog = () => {
  const wrapper = mount(UpdatePasswordDialog, {
    global: {
      plugins: [i18n, store],
      stubs: { teleport: true },
    },
  });
  wrappers.push(wrapper);
  return wrapper;
};

const { open, close, isOpen } = usePasswordReset();

describe("UpdatePasswordDialog", () => {
  const assign = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("location", { ...window.location, assign });
    resetPasswordComplexityCache();
    close();
    (passwordPolicyService.getComplexity as any).mockResolvedValue({ data: STRICT_COMPLEXITY });
    (userService.update as any).mockResolvedValue({ data: {} });
  });

  afterEach(() => {
    wrappers.forEach((wrapper) => wrapper.unmount());
    wrappers = [];
    close();
    vi.stubGlobal("location", realLocation);
    // A sign-out that reached the reload leaves its flags and the signed-out user behind, as the reload would clear them.
    cancelDraftSignOut();
    resumeDraftSession();
    localStorage.clear();
  });

  it("renders nothing until the user is flagged", async () => {
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find('[data-test="password-reset-dialog"]').exists()).toBe(false);
  });

  it("reads the complexity when it opens", async () => {
    open("policy_tightened");
    mountDialog();
    await flushPromises();

    expect(passwordPolicyService.getComplexity).toHaveBeenCalledWith("acme");
  });

  it("still fetches the complexity when no organization is selected", async () => {
    // A blocked user's org list is refused too, so no organization is ever selected for them.
    store.state.selectedOrganization = undefined as any;

    open("policy_tightened");
    mountDialog();
    await flushPromises();

    expect(passwordPolicyService.getComplexity).toHaveBeenCalledWith("default");

    store.state.selectedOrganization = { identifier: "acme" } as any;
  });

  it("submits the password change to a real org when none is selected", async () => {
    // /api/undefined/users 401s, and the global 401 handler would make a failed change look like a success.
    store.state.selectedOrganization = undefined as any;

    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    await (wrapper.vm as any).submit({
      old_password: "old-secret",
      new_password: "New-Secret-1!",
      confirm_password: "New-Secret-1!",
    });
    await flushPromises();

    expect(userService.update).toHaveBeenCalledWith(expect.anything(), "default", "maya@acme.io");

    store.state.selectedOrganization = { identifier: "acme" } as any;
  });

  it("builds the checklist from the policy, not a hardcoded list", async () => {
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    for (const key of ["minLength", "maxLength", "uppercase", "lowercase", "digit", "special"]) {
      expect(wrapper.find(`[data-test="password-requirement-${key}"]`).exists()).toBe(true);
    }
  });

  it("shows one row for a policy that enforces one thing", async () => {
    (passwordPolicyService.getComplexity as any).mockResolvedValue({
      data: {
        ...STRICT_COMPLEXITY,
        max_length: 0,
        require_uppercase: false,
        require_lowercase: false,
        require_digit: false,
        require_special: false,
      },
    });

    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.findAll('[data-test^="password-requirement-"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="password-requirement-minLength"]').exists()).toBe(true);
  });

  it("ticks requirements as the new password is typed", async () => {
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    const metBefore = wrapper
      .find('[data-test="password-requirement-uppercase"]')
      .classes()
      .join(" ");
    expect(metBefore).toContain("text-text-secondary");

    await wrapper
      .find('[data-test="password-reset-dialog-new-password"] input')
      .setValue("Abcdefghijk1!");
    await flushPromises();

    const metAfter = wrapper
      .find('[data-test="password-requirement-uppercase"]')
      .classes()
      .join(" ");
    expect(metAfter).toContain("text-status-positive");
  });

  it("reveals the new password when its toggle is clicked", async () => {
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    const input = () => wrapper.find('[data-test="password-reset-dialog-new-password"] input');
    expect(input().attributes("type")).toBe("password");

    await wrapper.find('[data-test="password-reset-dialog-new-password-reveal"]').trigger("click");
    expect(input().attributes("type")).toBe("text");
  });

  it("never advertises a rule the server does not enforce", async () => {
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    // The mockup lists it; PasswordPolicy has no such field.
    expect(wrapper.text()).not.toContain("email");
  });

  it("still renders a usable form when the complexity fetch fails", async () => {
    (passwordPolicyService.getComplexity as any).mockRejectedValue(new Error("nope"));

    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find('[data-test="password-reset-dialog-new-password"]').exists()).toBe(true);
  });

  it("shows the reason the middleware gave", async () => {
    open("rotation_expired");
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find('[data-test="password-reset-dialog-banner"]').text()).toContain("expired");
  });

  it("submits the change_password payload for the signed-in user", async () => {
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    await (wrapper.vm as any).submit({
      old_password: "old-secret",
      new_password: "New-Secret-1!",
      confirm_password: "New-Secret-1!",
    });
    await flushPromises();

    expect(userService.update).toHaveBeenCalledWith(
      { change_password: true, old_password: "old-secret", new_password: "New-Secret-1!" },
      "acme",
      "maya@acme.io",
    );
  });

  it("signs out with editors offering only Discard, and stays open when an editor keeps the user", async () => {
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();
    let sawDiscardOnly = false;
    const editorGuard = (to: { path: string }) => {
      if (to.path !== "/logout") return true;
      sawDiscardOnly = draftSignOutDiscardOnly.value;
      return false;
    };
    routerGuards.unshift(editorGuard);
    try {
      await (wrapper.vm as unknown as { signOut: () => Promise<void> }).signOut();
      await flushPromises();
    } finally {
      routerGuards.splice(routerGuards.indexOf(editorGuard), 1);
    }

    expect(sawDiscardOnly).toBe(true);
    expect(draftSignOutDiscardOnly.value).toBe(false);
    expect(invalidateLoginDataMock).not.toHaveBeenCalled();
    expect(stopSessionServices).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(isOpen.value).toBe(true);
  });

  it("confirms discarding the user's drafts before its Sign out, as the menu's Sign out does", async () => {
    const scope = { kind: "slo" as const, org: "acme", entityId: null, userEmail: "maya@acme.io" };
    writeEditorDraft(scope, { data: { name: "unsaved" } });
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    await wrapper.find('[data-test="o-dialog-neutral-btn"]').trigger("click");
    await flushPromises();
    expect(pushMock).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="editor-draft-signout-message"]').text()).toBe(
      "You have 1 unsaved draft in this browser. Signing out discards it.",
    );
    expect(readEditorDraft(scope)).not.toBeNull();

    await wrapper.find('[data-test="editor-draft-signout-confirm"]').trigger("click");
    await flushPromises();
    expect(pushMock).toHaveBeenCalledWith("/logout");
    expect(assign).toHaveBeenCalledTimes(1);
    resumeDraftSession();
    expect(readEditorDraft(scope)).toBeNull();
    localStorage.clear();
  });

  it("signs out at once from its Sign out when the user has no drafts", async () => {
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    await wrapper.find('[data-test="o-dialog-neutral-btn"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="editor-draft-signout-dialog"]').exists()).toBe(false);
    expect(pushMock).toHaveBeenCalledWith("/logout");
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("signs the user out on success, because the cookie is the old password", async () => {
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    await (wrapper.vm as any).submit({
      old_password: "old-secret",
      new_password: "New-Secret-1!",
      confirm_password: "New-Secret-1!",
    });
    await flushPromises();

    expect(invalidateLoginDataMock).toHaveBeenCalled();
    expect(stopSessionServices).toHaveBeenCalledTimes(1);
    expect(pushMock).toHaveBeenCalledWith("/logout");
    expect(assign).toHaveBeenCalledTimes(1);
    expect(isOpen.value).toBe(false);
  });

  it("keeps the user's drafts once the password has changed, as an expired session does", async () => {
    const scope = { kind: "slo" as const, org: "acme", entityId: null, userEmail: "maya@acme.io" };
    writeEditorDraft(scope, { data: { name: "unsaved" } });
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    await (wrapper.vm as unknown as { submit: (v: UpdatePasswordForm) => Promise<void> }).submit({
      old_password: "old-secret",
      new_password: "New-Secret-1!",
      confirm_password: "New-Secret-1!",
    });
    await flushPromises();

    expect(assign).toHaveBeenCalledTimes(1);
    resumeDraftSession();
    expect(readEditorDraft(scope)?.data).toEqual({ name: "unsaved" });
    localStorage.clear();
  });

  it("cannot be kept in the old session once the password has changed", async () => {
    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();
    let sawForced = false;
    const editorGuard = (to: { path: string }) => {
      if (to.path !== "/logout") return true;
      sawForced = draftSignOutForced.value;
      return false;
    };
    routerGuards.unshift(editorGuard);
    const vm = wrapper.vm as unknown as {
      submit: (
        values: Record<"old_password" | "new_password" | "confirm_password", string>,
      ) => Promise<void>;
    };
    try {
      await vm.submit({
        old_password: "old-secret",
        new_password: "New-Secret-1!",
        confirm_password: "New-Secret-1!",
      });
      await flushPromises();
    } finally {
      routerGuards.splice(routerGuards.indexOf(editorGuard), 1);
    }

    expect(sawForced).toBe(true);
    expect(invalidateLoginDataMock).toHaveBeenCalled();
    expect(stopSessionServices).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(isOpen.value).toBe(false);
  });

  it("clears the reuse error on edit", async () => {
    vi.mocked(userService.update).mockRejectedValue({
      response: { data: { message: "New password matches one of your last 5 passwords" } },
    });

    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    await (
      wrapper.vm as unknown as { submit: (values: UpdatePasswordForm) => Promise<void> }
    ).submit({
      old_password: "old-secret",
      new_password: "New-Secret-1!",
      confirm_password: "New-Secret-1!",
    });
    await flushPromises();

    const fieldError = () => wrapper.find('[data-test="password-reset-dialog-new-password-error"]');
    expect(fieldError().exists()).toBe(true);
    expect(fieldError().text()).toContain("last 5 passwords");

    await wrapper
      .find('[data-test="password-reset-dialog-new-password"] input')
      .setValue("New-Secret-2!");
    await flushPromises();

    expect(fieldError().exists()).toBe(false);
  });

  it("keeps the dialog open and does not sign out when the current password is wrong", async () => {
    (userService.update as any).mockRejectedValue({
      response: { data: { message: "Invalid old password" } },
    });

    open("policy_tightened");
    const wrapper = mountDialog();
    await flushPromises();

    await (wrapper.vm as any).submit({
      old_password: "wrong",
      new_password: "New-Secret-1!",
      confirm_password: "New-Secret-1!",
    });
    await flushPromises();

    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "error", message: "Invalid old password" }),
    );
    expect(pushMock).not.toHaveBeenCalled();
    expect(isOpen.value).toBe(true);
  });
});
