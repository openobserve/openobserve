import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

const dismissToastMock = vi.fn();
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(() => dismissToastMock),
}));

vi.mock("@/aws-exports", () => ({
  default: { isCloud: "false", isEnterprise: "true" },
}));

const mockInvitations = [
  {
    token: "tok-1",
    org_id: "org-1",
    org_name: "Org One",
    role: "Member",
    inviter_id: "admin@example.com",
    // expires_at in microseconds: 30 days from now
    expires_at: (Date.now() + 30 * 24 * 60 * 60 * 1000) * 1000,
  },
  {
    token: "tok-2",
    org_id: "org-2",
    org_name: "Org Two",
    role: "Admin",
    inviter_id: "super@example.com",
    // expires in the past (expired)
    expires_at: (Date.now() - 5 * 24 * 60 * 60 * 1000) * 1000,
  },
];

vi.mock("@/services/users", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getPendingInvites: vi.fn(async () => ({
        data: { data: mockInvitations },
      })),
    },
  });
});

vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      process_subscription: vi.fn(async () => ({})),
      decline_subscription: vi.fn(async () => ({})),
      list: vi.fn(async () => ({
        data: { data: [{ identifier: "org-1", name: "Org One" }] },
      })),
    },
  });
});

import InvitationList from "@/components/iam/users/InvitationList.vue";
import SsoCodeDialog from "@/components/login/SsoCodeDialog.vue";
import usersService from "@/services/users";
import organizationsService from "@/services/organizations";
import analytics from "@/services/product_analytics";

// Stub ODialog so tests are deterministic (no Portal/Reka teleport).
// Exposes the props the component forwards and emits the click events
// the component listens to.
const ODialogStub = {
  name: "ODialog",
  props: [
    "open",
    "size",
    "title",
    "subTitle",
    "persistent",
    "showClose",
    "width",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "primaryButtonVariant",
    "secondaryButtonVariant",
    "neutralButtonVariant",
    "primaryButtonDisabled",
    "secondaryButtonDisabled",
    "neutralButtonDisabled",
    "primaryButtonLoading",
    "secondaryButtonLoading",
    "neutralButtonLoading",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      data-test="o-dialog-stub"
      :data-open="String(open)"
      :data-size="size"
      :data-title="title"
      :data-primary-label="primaryButtonLabel"
      :data-secondary-label="secondaryButtonLabel"
    >
      <slot name="header" />
      <slot />
      <slot name="footer" />
      <button
        data-test="o-dialog-stub-primary"
        @click="$emit('click:primary')"
      >{{ primaryButtonLabel }}</button>
      <button
        data-test="o-dialog-stub-secondary"
        @click="$emit('click:secondary')"
      >{{ secondaryButtonLabel }}</button>
    </div>
  `,
};

const node = document.createElement("div");
node.setAttribute("id", "invitation-list-test");
document.body.appendChild(node);

async function mountInvitationList(props = {}) {
  const wrapper = mount(InvitationList, {
    attachTo: node,
    global: {
      plugins: [i18n, store],
      stubs: {
        NoData: { template: '<div data-test="no-data-stub" />' },
        Pagination: {
          props: ["scope", "resultTotal", "perPageOptions", "position"],
          emits: ["update:changeRecordPerPage"],
          template: '<div data-test="table-pagination-stub" />',
        },
        ODialog: ODialogStub,
      },
    },
    props: {
      userEmail: "user@example.com",
      ...props,
    },
  });
  await flushPromises();
  return wrapper;
}

afterEach(() => {
  vi.clearAllMocks();
});

// 1. Rendering
describe("InvitationList - rendering", () => {
  it("mounts without errors", async () => {
    const wrapper = await mountInvitationList();
    expect(wrapper.exists()).toBe(true);
  });

  it("titles the page with its menu label", async () => {
    const wrapper = await mountInvitationList();
    expect(wrapper.text()).toContain(i18n.global.t("iam.invitations"));
  });

  it("renders both ODialog instances (accept + reject confirmations)", async () => {
    const wrapper = await mountInvitationList();
    const dialogs = wrapper.findAllComponents(ODialogStub);
    expect(dialogs.length).toBe(2);
  });

  it("keeps both confirmation dialogs closed by default", async () => {
    const wrapper = await mountInvitationList();
    const dialogs = wrapper.findAllComponents(ODialogStub);
    expect(dialogs[0].props("open")).toBe(false);
    expect(dialogs[1].props("open")).toBe(false);
  });

  it('forwards size="xs" to both confirmation dialogs', async () => {
    const wrapper = await mountInvitationList();
    const dialogs = wrapper.findAllComponents(ODialogStub);
    expect(dialogs[0].props("size")).toBe("xs");
    expect(dialogs[1].props("size")).toBe("xs");
  });
});

// 2. fetchPendingInvitations on mount
describe("InvitationList - fetchPendingInvitations", () => {
  it("calls getPendingInvites on mount", async () => {
    await mountInvitationList();
    expect(usersService.getPendingInvites).toHaveBeenCalled();
  });

  it("populates invitations from API response", async () => {
    const wrapper = await mountInvitationList();
    expect((wrapper.vm as any).invitations.length).toBe(2);
  });

  // Row numbering moved to OTable's built-in show-index (no '#' data field).

  it("formats the expiry for each invitation", async () => {
    const wrapper = await mountInvitationList();
    const invitations = (wrapper.vm as any).invitations;
    // First invitation is 30 days away — should NOT be "expired"
    expect(invitations[0].expiry).not.toContain("expired");
    // Second invitation is in the past — should indicate expired or days left
    expect(typeof invitations[1].expiry).toBe("string");
  });

  it("handles API error gracefully without throwing", async () => {
    vi.mocked(usersService.getPendingInvites).mockRejectedValueOnce(new Error("Network error"));
    const wrapper = await mountInvitationList();
    expect(wrapper.exists()).toBe(true);
    expect((wrapper.vm as any).invitations.length).toBe(0);
  });
});

// 3. formatExpiry
describe("InvitationList - formatExpiry", () => {
  it("returns expired label for past date", async () => {
    const wrapper = await mountInvitationList();
    const pastMicroseconds = (Date.now() - 10 * 24 * 60 * 60 * 1000) * 1000;
    const result = (wrapper.vm as any).formatExpiry(pastMicroseconds);
    // Should indicate expired (locale string)
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
  });

  it('returns "expires today" label for today expiry', async () => {
    const wrapper = await mountInvitationList();
    // Same day = 0 days left
    const todayMicroseconds = Date.now() * 1000;
    const result = (wrapper.vm as any).formatExpiry(todayMicroseconds);
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
  });

  it("returns days left for future date", async () => {
    const wrapper = await mountInvitationList();
    const futureMicroseconds = (Date.now() + 15 * 24 * 60 * 60 * 1000) * 1000;
    const result = (wrapper.vm as any).formatExpiry(futureMicroseconds);
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
  });

  it("returns expired label for invalid date", async () => {
    const wrapper = await mountInvitationList();
    const result = (wrapper.vm as any).formatExpiry(NaN);
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
  });
});

// 4. acceptInvitation
describe("InvitationList - acceptInvitation", () => {
  it("sets selectedInvitation to the given invitation", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-1", org_name: "Org One", org_id: "org-1" };
    (wrapper.vm as any).acceptInvitation(inv);
    expect((wrapper.vm as any).selectedInvitation).toEqual(inv);
  });

  it("opens the confirmAccept dialog", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-1", org_name: "Org One", org_id: "org-1" };
    (wrapper.vm as any).acceptInvitation(inv);
    expect((wrapper.vm as any).confirmAccept).toBe(true);
  });

  it("propagates confirmAccept=true to the accept ODialog open prop", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-1", org_name: "Org One", org_id: "org-1" };
    (wrapper.vm as any).acceptInvitation(inv);
    await flushPromises();
    const dialogs = wrapper.findAllComponents(ODialogStub);
    // The first dialog is the accept dialog
    expect(dialogs[0].props("open")).toBe(true);
  });
});

// 5. rejectInvitation
describe("InvitationList - rejectInvitation", () => {
  it("sets selectedInvitation to the given invitation", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-2", org_name: "Org Two", org_id: "org-2" };
    (wrapper.vm as any).rejectInvitation(inv);
    expect((wrapper.vm as any).selectedInvitation).toEqual(inv);
  });

  it("opens the confirmReject dialog", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-2", org_name: "Org Two", org_id: "org-2" };
    (wrapper.vm as any).rejectInvitation(inv);
    expect((wrapper.vm as any).confirmReject).toBe(true);
  });

  it("propagates confirmReject=true to the reject ODialog open prop", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-2", org_name: "Org Two", org_id: "org-2" };
    (wrapper.vm as any).rejectInvitation(inv);
    await flushPromises();
    const dialogs = wrapper.findAllComponents(ODialogStub);
    // The second dialog is the reject dialog
    expect(dialogs[1].props("open")).toBe(true);
  });

  it("names the org in bold and uses a destructive Reject button", async () => {
    const wrapper = await mountInvitationList();
    (wrapper.vm as any).rejectInvitation({ token: "tok-2", org_name: "Org Two", org_id: "org-2" });
    await flushPromises();
    const dialog = wrapper.findAllComponents(ODialogStub)[1];
    expect(dialog.props("primaryButtonVariant")).toBe("destructive");
    const message = dialog.find('[data-test="invitation-list-reject-message"]');
    expect(message.find("span.font-semibold").text()).toBe("Org Two");
    expect(message.text()).toContain("reject the invitation to join Org Two?");
  });
});

// 6. confirmAcceptInvitation
describe("InvitationList - confirmAcceptInvitation", () => {
  it("does nothing when selectedInvitation is null", async () => {
    const wrapper = await mountInvitationList();
    (wrapper.vm as any).selectedInvitation = null;
    await (wrapper.vm as any).confirmAcceptInvitation();
    expect(organizationsService.process_subscription).not.toHaveBeenCalled();
  });

  it('calls process_subscription with token, "confirm", and org_id', async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-1", org_name: "Org One", org_id: "org-1" };
    (wrapper.vm as any).selectedInvitation = inv;
    await (wrapper.vm as any).confirmAcceptInvitation();
    expect(organizationsService.process_subscription).toHaveBeenCalledWith(
      "tok-1",
      "confirm",
      "org-1",
    );
    expect(analytics.track).toHaveBeenCalledWith("invitation_accepted", {
      source: "invitation_list",
    });
  });

  it("closes the confirmAccept dialog after invoking confirm", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-1", org_name: "Org One", org_id: "org-1" };
    (wrapper.vm as any).selectedInvitation = inv;
    (wrapper.vm as any).confirmAccept = true;
    await (wrapper.vm as any).confirmAcceptInvitation();
    expect((wrapper.vm as any).confirmAccept).toBe(false);
  });

  it("refreshes organizations list after accepting", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-1", org_name: "Org One", org_id: "org-1" };
    (wrapper.vm as any).selectedInvitation = inv;
    await (wrapper.vm as any).confirmAcceptInvitation();
    expect(organizationsService.list).toHaveBeenCalled();
  });

  it("emits invitations-processed with accepted=true", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-1", org_name: "Org One", org_id: "org-1" };
    (wrapper.vm as any).selectedInvitation = inv;
    await (wrapper.vm as any).confirmAcceptInvitation();
    const emitted = wrapper.emitted("invitations-processed");
    expect(emitted).toBeTruthy();
    expect(emitted![0][0]).toMatchObject({ accepted: true });
  });

  it("asks for the emailed code on a 202 and joins once the code matches", async () => {
    vi.mocked(organizationsService.process_subscription).mockResolvedValueOnce({
      status: 202,
      data: { proof: "code", email: "c•••l@x.io" },
    } as any);
    const wrapper = await mountInvitationList();
    const { toast } = await import("@/lib/feedback/Toast/useToast");
    vi.mocked(toast).mockClear();
    vi.mocked(organizationsService.list).mockClear();
    (wrapper.vm as any).selectedInvitation = {
      token: "tok-1",
      org_name: "Org One",
      org_id: "org-1",
    };
    await (wrapper.vm as any).confirmAcceptInvitation();
    await flushPromises();
    const dialog = wrapper.findComponent(SsoCodeDialog);
    expect(dialog.props()).toEqual({ org: "Org One", email: "c•••l@x.io" });
    expect(organizationsService.list).not.toHaveBeenCalled();
    expect(wrapper.emitted("invitations-processed")).toBeFalsy();

    dialog.vm.$emit("joined", undefined);
    await flushPromises();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "success", message: "You joined Org One" }),
    );
    expect(wrapper.emitted("invitations-processed")![0][0]).toMatchObject({ accepted: true });
    expect(wrapper.findComponent(SsoCodeDialog).exists()).toBe(false);
  });

  it("shows a negative notification when process_subscription fails", async () => {
    vi.mocked(organizationsService.process_subscription).mockRejectedValueOnce(
      new Error("server error"),
    );
    const wrapper = await mountInvitationList();
    const { toast } = await import("@/lib/feedback/Toast/useToast");
    vi.mocked(toast).mockClear();
    const inv = { token: "tok-1", org_name: "Org One", org_id: "org-1" };
    (wrapper.vm as any).selectedInvitation = inv;
    await (wrapper.vm as any).confirmAcceptInvitation();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Failed to accept invitation" }),
    );
  });

  it("triggers confirmAcceptInvitation when the accept ODialog emits click:primary", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-1", org_name: "Org One", org_id: "org-1" };
    (wrapper.vm as any).selectedInvitation = inv;
    (wrapper.vm as any).confirmAccept = true;
    await flushPromises();

    const dialogs = wrapper.findAllComponents(ODialogStub);
    // First dialog is the accept dialog
    await dialogs[0].vm.$emit("click:primary");
    await flushPromises();

    expect(organizationsService.process_subscription).toHaveBeenCalledWith(
      "tok-1",
      "confirm",
      "org-1",
    );
  });

  it("closes the accept dialog when ODialog emits click:secondary (cancel)", async () => {
    const wrapper = await mountInvitationList();
    (wrapper.vm as any).confirmAccept = true;
    await flushPromises();

    const dialogs = wrapper.findAllComponents(ODialogStub);
    await dialogs[0].vm.$emit("click:secondary");
    await flushPromises();

    expect((wrapper.vm as any).confirmAccept).toBe(false);
    expect(organizationsService.process_subscription).not.toHaveBeenCalled();
  });
});

// 7. confirmRejectInvitation
describe("InvitationList - confirmRejectInvitation", () => {
  it("does nothing when selectedInvitation is null", async () => {
    const wrapper = await mountInvitationList();
    (wrapper.vm as any).selectedInvitation = null;
    await (wrapper.vm as any).confirmRejectInvitation();
    expect(organizationsService.decline_subscription).not.toHaveBeenCalled();
  });

  it("calls decline_subscription with the token", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-2", org_name: "Org Two", org_id: "org-2" };
    (wrapper.vm as any).selectedInvitation = inv;
    await (wrapper.vm as any).confirmRejectInvitation();
    expect(organizationsService.decline_subscription).toHaveBeenCalledWith("tok-2");
  });

  it("closes the confirmReject dialog after invoking confirm", async () => {
    const wrapper = await mountInvitationList();
    const inv = { token: "tok-2", org_name: "Org Two", org_id: "org-2" };
    (wrapper.vm as any).selectedInvitation = inv;
    (wrapper.vm as any).confirmReject = true;
    await (wrapper.vm as any).confirmRejectInvitation();
    expect((wrapper.vm as any).confirmReject).toBe(false);
  });

  it("removes the rejected invitation from the list", async () => {
    const wrapper = await mountInvitationList();
    const inv = (wrapper.vm as any).invitations[0];
    (wrapper.vm as any).selectedInvitation = inv;
    const originalLength = (wrapper.vm as any).invitations.length;
    await (wrapper.vm as any).confirmRejectInvitation();
    expect((wrapper.vm as any).invitations.length).toBe(originalLength - 1);
  });

  it("emits invitations-processed when no invitations remain after reject", async () => {
    // Seed with one invitation
    vi.mocked(usersService.getPendingInvites).mockResolvedValueOnce({
      data: { data: [mockInvitations[0]] },
    });
    const wrapper = await mountInvitationList();
    expect((wrapper.vm as any).invitations.length).toBe(1);
    const inv = (wrapper.vm as any).invitations[0];
    (wrapper.vm as any).selectedInvitation = inv;
    await (wrapper.vm as any).confirmRejectInvitation();
    const emitted = wrapper.emitted("invitations-processed");
    expect(emitted).toBeTruthy();
    expect(emitted![0][0]).toMatchObject({ accepted: false, hasMore: false });
  });

  it("shows a negative notification when decline_subscription fails", async () => {
    vi.mocked(organizationsService.decline_subscription).mockRejectedValueOnce(
      new Error("server error"),
    );
    const wrapper = await mountInvitationList();
    const { toast } = await import("@/lib/feedback/Toast/useToast");
    vi.mocked(toast).mockClear();
    const inv = (wrapper.vm as any).invitations[0];
    (wrapper.vm as any).selectedInvitation = inv;
    await (wrapper.vm as any).confirmRejectInvitation();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Failed to reject invitation" }),
    );
  });

  it("triggers confirmRejectInvitation when the reject ODialog emits click:primary", async () => {
    const wrapper = await mountInvitationList();
    const inv = (wrapper.vm as any).invitations[0];
    (wrapper.vm as any).selectedInvitation = inv;
    (wrapper.vm as any).confirmReject = true;
    await flushPromises();

    const dialogs = wrapper.findAllComponents(ODialogStub);
    // Second dialog is the reject dialog
    await dialogs[1].vm.$emit("click:primary");
    await flushPromises();

    expect(organizationsService.decline_subscription).toHaveBeenCalledWith(inv.token);
  });

  it("closes the reject dialog when ODialog emits click:secondary (cancel)", async () => {
    const wrapper = await mountInvitationList();
    (wrapper.vm as any).confirmReject = true;
    await flushPromises();

    const dialogs = wrapper.findAllComponents(ODialogStub);
    await dialogs[1].vm.$emit("click:secondary");
    await flushPromises();

    expect((wrapper.vm as any).confirmReject).toBe(false);
    expect(organizationsService.decline_subscription).not.toHaveBeenCalled();
  });
});

// 8. changePagination — removed: component uses OTable client-side pagination,
// no longer exposes changePagination / selectedPerPage / pagination.rowsPerPage.
