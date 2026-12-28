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

import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import InviteMembersDialog from "@/components/iam/users/InviteMembersDialog.vue";
import {
  makeMemberInvitationSchema,
  memberInvitationDefaults,
  pickDefaultInviteRole,
  splitInviteEmails,
} from "@/components/iam/users/MemberInvitation.schema";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      add_members: vi.fn(),
      update_member_role: vi.fn(),
    },
  });
});

vi.mock("@/services/users", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getRoles: vi.fn(),
    },
  });
});

vi.mock("@/services/product_analytics", () => ({
  default: { track: vi.fn() },
}));

const { mockToast } = vi.hoisted(() => ({
  mockToast: vi.fn(),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

import organizationsService from "@/services/organizations";
import usersService from "@/services/users";
import analytics from "@/services/product_analytics";

const ROLES = [
  { label: "Admin", value: "admin" },
  { label: "Editor", value: "editor" },
  { label: "Viewer", value: "viewer" },
];

const t = (key: string) => i18n.global.t(key) as string;
const ORG = store.state.selectedOrganization.identifier;

async function mountDialog(props: Record<string, unknown> = {}) {
  const wrapper = mount(InviteMembersDialog, {
    global: { plugins: [store, i18n] },
    props: { open: true, ...props },
    attachTo: document.body,
  });
  await flushPromises();
  return wrapper;
}

const getForm = (wrapper: VueWrapper<any>) => wrapper.findComponent({ name: "OForm" });

const setEmail = (wrapper: VueWrapper<any>, value: string) =>
  getForm(wrapper).vm.form.setFieldValue("email", value);

const submitForm = async (wrapper: VueWrapper<any>) => {
  await getForm(wrapper).vm.form.handleSubmit();
  await flushPromises();
};

const okResponse = (message = "Invited") =>
  ({ data: { message, data: { invalid_members: null } } }) as any;

describe("MemberInvitation.schema", () => {
  it("splits on ; and , and drops blanks", () => {
    expect(splitInviteEmails(" a@x.com; b@x.com,,c@x.com ; ")).toEqual([
      "a@x.com",
      "b@x.com",
      "c@x.com",
    ]);
  });

  it("defaults the role to editor when the org offers it", () => {
    expect(pickDefaultInviteRole(ROLES)).toBe("editor");
  });

  it("falls back to the first option when editor is not offered", () => {
    expect(
      pickDefaultInviteRole([
        { label: "Viewer", value: "viewer" },
        { label: "Admin", value: "admin" },
      ]),
    ).toBe("viewer");
  });

  it("returns an empty role when there are no options", () => {
    expect(pickDefaultInviteRole([])).toBe("");
    expect(pickDefaultInviteRole(undefined)).toBe("");
  });

  it("never defaults the role to admin on its own", () => {
    expect(memberInvitationDefaults()).toEqual({ email: "", role: "" });
    const parsed = makeMemberInvitationSchema(t).safeParse({ email: "a@x.com", role: "" });
    expect(parsed.success).toBe(false);
  });
});

describe("InviteMembersDialog", () => {
  let wrapper: VueWrapper<any>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(usersService.getRoles).mockResolvedValue({ data: ROLES } as any);
  });

  afterEach(() => {
    wrapper?.unmount();
    document.body.innerHTML = "";
  });

  describe("rendering", () => {
    it("renders the labelled email and role fields", async () => {
      wrapper = await mountDialog();
      expect(
        document.querySelector('[data-test="invite-members-dialog-emails-input"]'),
      ).not.toBeNull();
      expect(
        document.querySelector('[data-test="invite-members-dialog-role-select"]'),
      ).not.toBeNull();
      expect(document.body.textContent).toContain("Email addresses");
      expect(document.body.textContent).toContain("Separate addresses with commas or semicolons.");
      expect(document.body.textContent).toContain("Send invites");
    });

    it("fetches the role options for the current org", async () => {
      wrapper = await mountDialog();
      expect(usersService.getRoles).toHaveBeenCalledWith(ORG);
    });

    it("seeds a blank email and the editor role", async () => {
      wrapper = await mountDialog();
      expect(getForm(wrapper).vm.form.state.values).toEqual({ email: "", role: "editor" });
    });

    it("seeds the first role when editor is not offered", async () => {
      vi.mocked(usersService.getRoles).mockResolvedValue({
        data: [
          { label: "Viewer", value: "viewer" },
          { label: "Admin", value: "admin" },
        ],
      } as any);
      wrapper = await mountDialog();
      expect(getForm(wrapper).vm.form.state.values.role).toBe("viewer");
    });

    it("prefills the email from initialEmail", async () => {
      wrapper = await mountDialog({ initialEmail: "new@example.com" });
      expect(getForm(wrapper).vm.form.state.values.email).toBe("new@example.com");
    });

    it("still renders the form when the role list fails to load", async () => {
      vi.mocked(usersService.getRoles).mockRejectedValue(new Error("boom"));
      wrapper = await mountDialog();
      expect(getForm(wrapper).exists()).toBe(true);
      expect(getForm(wrapper).vm.form.state.values.role).toBe("");
    });
  });

  describe("schema validation (real OForm)", () => {
    it("blocks submit and does NOT call add_members when email is empty", async () => {
      wrapper = await mountDialog();
      await submitForm(wrapper);

      expect(getForm(wrapper).vm.form.state.isValid).toBe(false);
      expect(organizationsService.add_members).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("Please enter correct email id.");
    });

    it("blocks submit when an email address is invalid", async () => {
      wrapper = await mountDialog();
      setEmail(wrapper, "not-an-email");
      await submitForm(wrapper);

      expect(getForm(wrapper).vm.form.state.isValid).toBe(false);
      expect(organizationsService.add_members).not.toHaveBeenCalled();
    });

    it("blocks submit when one of several addresses is invalid", async () => {
      wrapper = await mountDialog();
      setEmail(wrapper, "good@example.com, bad-email");
      await submitForm(wrapper);

      expect(getForm(wrapper).vm.form.state.isValid).toBe(false);
      expect(organizationsService.add_members).not.toHaveBeenCalled();
    });

    it("blocks submit when no role is chosen", async () => {
      vi.mocked(usersService.getRoles).mockResolvedValue({ data: [] } as any);
      wrapper = await mountDialog();
      setEmail(wrapper, "new@example.com");
      await submitForm(wrapper);

      expect(organizationsService.add_members).not.toHaveBeenCalled();
    });
  });

  describe("submit payload", () => {
    beforeEach(() => {
      vi.mocked(organizationsService.add_members).mockResolvedValue(okResponse());
    });

    it("submits a single valid email (lowercased) with the default role", async () => {
      wrapper = await mountDialog();
      setEmail(wrapper, "New@Example.com");
      await submitForm(wrapper);

      expect(organizationsService.add_members).toHaveBeenCalledTimes(1);
      expect(organizationsService.add_members).toHaveBeenCalledWith(
        { invites: ["new@example.com"], role: "editor" },
        ORG,
      );
    });

    it("splits on ; and , lowercases and dedupes", async () => {
      wrapper = await mountDialog();
      setEmail(wrapper, "a@example.com; B@example.com, A@Example.com");
      await submitForm(wrapper);

      expect(organizationsService.add_members).toHaveBeenCalledWith(
        { invites: ["a@example.com", "b@example.com"], role: "editor" },
        ORG,
      );
    });

    it("trims whitespace around each email before inviting", async () => {
      wrapper = await mountDialog();
      setEmail(wrapper, "  a@example.com  ;  b@example.com  ");
      await submitForm(wrapper);

      expect(organizationsService.add_members).toHaveBeenCalledWith(
        { invites: ["a@example.com", "b@example.com"], role: "editor" },
        ORG,
      );
    });

    it("submits with a selected non-default role", async () => {
      wrapper = await mountDialog();
      getForm(wrapper).vm.form.setFieldValue("role", "admin");
      setEmail(wrapper, "new@example.com");
      await submitForm(wrapper);

      expect(organizationsService.add_members).toHaveBeenCalledWith(
        { invites: ["new@example.com"], role: "admin" },
        ORG,
      );
    });
  });

  describe("invite behavior", () => {
    it("emits inviteSent and closes on success", async () => {
      vi.mocked(organizationsService.add_members).mockResolvedValue(okResponse("Invited"));
      wrapper = await mountDialog();
      setEmail(wrapper, "new@example.com");
      await submitForm(wrapper);

      expect(wrapper.emitted("inviteSent")).toBeTruthy();
      expect(wrapper.emitted("update:open")?.[0]).toEqual([false]);
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "success", message: "1 invite sent" }),
      );
    });

    it("tracks the invitation via product analytics", async () => {
      vi.mocked(organizationsService.add_members).mockResolvedValue(okResponse());
      wrapper = await mountDialog();
      setEmail(wrapper, "new@example.com");
      await submitForm(wrapper);

      expect(analytics.track).toHaveBeenCalledWith("Button Click", {
        button: "Invite User",
        user_org: ORG,
        page: "Users",
      });
    });

    it("shows an error toast and stays open when invalid_members are returned", async () => {
      vi.mocked(organizationsService.add_members).mockResolvedValue({
        data: { message: "x", data: { invalid_members: ["bad@x.com"] } },
      } as any);
      wrapper = await mountDialog();
      setEmail(wrapper, "new@example.com");
      await submitForm(wrapper);

      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: "Error while member invitation: bad@x.com",
        }),
      );
      expect(wrapper.emitted("inviteSent")).toBeFalsy();
      expect(wrapper.emitted("update:open")).toBeFalsy();
    });

    it("shows an error toast when the service rejects", async () => {
      vi.mocked(organizationsService.add_members).mockRejectedValue({
        response: { data: { message: "Server error" } },
      });
      wrapper = await mountDialog();
      setEmail(wrapper, "new@example.com");
      await submitForm(wrapper);

      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "Server error" }),
      );
      expect(wrapper.emitted("inviteSent")).toBeFalsy();
      expect(analytics.track).toHaveBeenCalled();
    });

    it("closes from the cancel button", async () => {
      wrapper = await mountDialog();
      wrapper.findComponent({ name: "ODialog" }).vm.$emit("click:secondary");
      expect(wrapper.emitted("update:open")?.[0]).toEqual([false]);
    });
  });
  describe("invitees who are already members", () => {
    const answer = (rows: [string, string | null][]) =>
      ({
        data: {
          message: "x",
          data: {
            invalid_members: null,
            invitees: rows.map(([email, role]) => ({
              email,
              status: role ? "member" : "invited",
              current_role: role ?? undefined,
            })),
          },
        },
      }) as any;
    const note = () =>
      document.querySelector('[data-test="invite-members-dialog-member-note"]')?.textContent ?? "";
    const changeButton = () =>
      document.querySelector<HTMLButtonElement>('[data-test="invite-members-dialog-change-roles"]');
    const toasts = () => mockToast.mock.calls.map((call) => call[0].message);

    it("a mixed batch toasts only the sent invites and keeps the member's note", async () => {
      vi.mocked(organizationsService.add_members).mockResolvedValue(
        answer([
          ["gina@acme.io", "viewer"],
          ["carol@acme.io", null],
          ["ed@globex.io", null],
        ]),
      );
      wrapper = await mountDialog();
      setEmail(wrapper, "gina@acme.io, carol@acme.io, ed@globex.io");
      await submitForm(wrapper);

      expect(toasts()).toEqual(["2 invites sent"]);
      expect(wrapper.emitted("inviteSent")).toHaveLength(1);
      expect(wrapper.emitted("update:open")).toBeFalsy();
      expect(note()).toContain("gina@acme.io is already a member as Viewer.");
      expect(changeButton()?.textContent?.trim()).toBe("Change to Editor");
      expect(getForm(wrapper).vm.form.state.values.email).toBe("gina@acme.io");
    });

    const free = ["fay", "hal", "ivy", "jo", "kim"].map((name) => `${name}@free.io`);
    // The rule, said once per line; it names no count of the invitee's own and no other address.
    const rule = (limit: number, orgs: string) =>
      `One person can be in up to ${limit} free ${orgs}, and addresses that differ only by a +tag or letter case count as one person. Ask them to leave a free organization, or invite them from a paid organization.`;
    it.each([
      {
        name: "one, limit of one",
        limit: 1,
        refused: [["fay@free.io", "free_org_limit"]],
        lines: [
          "1 user was not invited",
          `Can't be invited to another free organization: fay@free.io ${rule(1, "organization")}`,
        ],
      },
      {
        name: "many, grouped by reason",
        limit: 3,
        refused: [
          ...free.map((email) => [email, "free_org_limit"]),
          ["x@blocked.example", "domain_not_allowed"],
          ["y@blocked.example", "domain_not_allowed"],
          ["ann@bad.example", "invalid_email"],
        ],
        lines: [
          "8 users were not invited",
          `Can't be invited to another free organization: fay@free.io, hal@free.io, ivy@free.io, and 2 more ${rule(3, "organizations")}`,
          "Email domain not allowed: x@blocked.example and y@blocked.example",
          "Not a valid email address: ann@bad.example",
        ],
      },
      {
        name: "several per reason",
        limit: 3,
        refused: [
          ["x@blocked.example", "domain_not_allowed"],
          ["z@closed.example", "domain_not_allowed"],
          ["ann@bad.example", "invalid_email"],
          ["bo@bad.example", "invalid_email"],
        ],
        lines: [
          "4 users were not invited",
          "Email domains not allowed: x@blocked.example and z@closed.example",
          "Not valid email addresses: ann@bad.example and bo@bad.example",
        ],
      },
    ])(
      "refused invitees are named by reason and the rest are sent: $name",
      async ({ limit, refused, lines }) => {
        const refusedAnswer = answer([["carol@acme.io", null]]);
        for (const [email, code] of refused) {
          refusedAnswer.data.data.invitees.push({
            email,
            status: "not_invited",
            reason: `server text for ${email}`,
            reason_code: code,
            free_org_limit: code === "free_org_limit" ? limit : undefined,
          });
        }
        vi.mocked(organizationsService.add_members).mockResolvedValue(refusedAnswer);
        wrapper = await mountDialog();
        const emails = refused.map(([email]) => email);
        setEmail(wrapper, ["carol@acme.io", ...emails].join(", "));
        await submitForm(wrapper);

        const note = document.querySelector('[data-test="invite-members-dialog-not-invited-note"]');
        const shown = Array.from(
          note?.querySelectorAll("[data-test^='invite-members-dialog-not-invited-line']") ?? [],
        );
        expect(toasts()).toEqual(["1 invite sent"]);
        expect(wrapper.emitted("update:open")).toBeFalsy();
        expect(shown.map((line) => line.textContent?.trim())).toEqual(lines);
        expect(getForm(wrapper).vm.form.state.values.email).toBe(emails.join(", "));
      },
    );

    it("nothing sent: no toast, then several roles change only after the confirm", async () => {
      vi.mocked(organizationsService.add_members).mockResolvedValue(
        answer([
          ["dana@acme.io", "viewer"],
          ["eli@acme.io", "admin"],
          ["kai@acme.io", "viewer"],
          ["lou@acme.io", "editor"],
          ["max@acme.io", "editor"],
        ]),
      );
      vi.mocked(organizationsService.update_member_role).mockResolvedValue({ data: {} } as any);
      wrapper = await mountDialog();
      setEmail(wrapper, "dana@acme.io, eli@acme.io, kai@acme.io, lou@acme.io, max@acme.io");
      await submitForm(wrapper);

      expect(mockToast).not.toHaveBeenCalled();
      expect(wrapper.emitted("inviteSent")).toBeFalsy();
      expect(note()).toContain("5 are already members of default Organization. No invites sent.");
      expect(note()).toContain("already Editor, no change");
      expect(changeButton()?.textContent?.trim()).toBe("Change 3 roles to Editor");
      changeButton()?.click();
      await flushPromises();
      expect(organizationsService.update_member_role).not.toHaveBeenCalled();

      await (wrapper.vm as any).$.setupState.changeRoles();
      await flushPromises();
      const changed = vi
        .mocked(organizationsService.update_member_role)
        .mock.calls.map(([body]) => (body as { email: string }).email);
      expect(changed).toEqual(["dana@acme.io", "eli@acme.io", "kai@acme.io"]);
      expect(toasts()).toEqual(["3 roles changed to Editor"]);
      expect(note()).toContain("All 5 are Editor now.");
      expect(changeButton()).toBeNull();
    });

    it("members who already have the role leave nothing to change", async () => {
      vi.mocked(organizationsService.add_members).mockResolvedValue(
        answer([
          ["lou@acme.io", "editor"],
          ["max@acme.io", "editor"],
        ]),
      );
      wrapper = await mountDialog();
      setEmail(wrapper, "lou@acme.io, max@acme.io");
      await submitForm(wrapper);

      expect(mockToast).not.toHaveBeenCalled();
      expect(note()).toContain(
        "2 are already members of default Organization as Editor. Nothing to change.",
      );
      expect(changeButton()).toBeNull();
    });

    it.each([
      ["its own mapping", { domain_org_mappings: [{ domain: "acme.io", org_id: ORG }] }],
      ["its billing group owner's mapping", { joining_domains: ["acme.io"] }],
    ])("says the invited role wins only for a domain that joins this org: %s", async (_, joins) => {
      const settings = store.state.organizationData.organizationSettings as any;
      Object.assign(settings, joins);
      try {
        wrapper = await mountDialog();
        const hint = () =>
          document.querySelector('[data-test="invite-members-dialog-role-hint"]')?.textContent;
        setEmail(wrapper, "ed@globex.io");
        await flushPromises();
        expect(hint()?.trim()).toBe("");
        setEmail(wrapper, "ed@globex.io, carol@acme.io");
        await flushPromises();
        expect(hint()?.trim()).toBe(
          "Users who join through acme.io get this role instead of the domain default",
        );
      } finally {
        delete settings.domain_org_mappings;
        delete settings.joining_domains;
      }
    });
  });
});
