import { beforeEach, describe, expect, it, vi } from "vitest";
import { confirmLeave, releaseLeave } from "@/lib/forms/SaveBar/useLeaveGuard";
import { organizationRepairs, switchOrganizationConfirmed } from "./organizationSwitch";

const assistant = vi.hoisted(() => ({ onOrgSwitch: vi.fn() }));
vi.mock("@/composables/assistant", () => ({
  assistantLifecycle: { onOrgSwitch: assistant.onOrgSwitch },
}));
vi.mock("@/utils/userOrgKey", () => ({ computeUserOrgKey: async () => "key" }));
vi.mock("@/lib/forms/SaveBar/useLeaveGuard", () => ({
  confirmLeave: vi.fn(),
  releaseLeave: vi.fn(),
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  isNavigationFailure: (value: { failed?: boolean } | undefined) => value?.failed === true,
}));
vi.mock("@/utils/zincutils", () => ({ useLocalOrganization: vi.fn() }));

const meta = { identifier: "_meta", label: "Meta" };

function context(routeName = "home") {
  const store = {
    state: {
      selectedOrganization: { identifier: "acme" },
      userInfo: { email: "a@example.invalid" },
    },
    dispatch: vi.fn(),
  };
  const router = {
    currentRoute: { value: { name: routeName, query: {} } },
    push: vi.fn(),
    replace: vi.fn().mockResolvedValue(undefined),
  };
  return { store, router, resetStreams: vi.fn() } as any;
}
const target = { name: "license", query: { org_identifier: "_meta" } };

beforeEach(() => {
  vi.clearAllMocks();
  assistant.onOrgSwitch.mockResolvedValue("proceed");
  vi.mocked(confirmLeave).mockResolvedValue(true);
});

describe("switchOrganizationConfirmed", () => {
  it("asks the assistant, then the page, before it switches and opens the target", async () => {
    const ctx = context();
    expect(await switchOrganizationConfirmed(ctx, meta, target)).toBe("switched");
    expect(assistant.onOrgSwitch).toHaveBeenCalledWith(
      { org: "_meta", userOrgKey: "key" },
      expect.anything(),
    );
    expect(confirmLeave).toHaveBeenCalledTimes(1);
    expect(ctx.resetStreams).toHaveBeenCalled();
    expect(ctx.router.push).toHaveBeenCalledWith(target);
    expect(ctx.store.dispatch).toHaveBeenCalledWith("setSelectedOrganization", meta);
  });

  it("changes nothing when the assistant prompt is cancelled", async () => {
    assistant.onOrgSwitch.mockResolvedValue("cancel");
    const ctx = context();
    expect(await switchOrganizationConfirmed(ctx, meta, target)).toBe("cancelled");
    expect(confirmLeave).not.toHaveBeenCalled();
    expect(ctx.router.push).not.toHaveBeenCalled();
  });

  it("goes on with the switch when the assistant cannot be reached", async () => {
    assistant.onOrgSwitch.mockRejectedValue(new Error("chunk failed to load"));
    const ctx = context();
    expect(await switchOrganizationConfirmed(ctx, meta, target)).toBe("switched");
    expect(ctx.store.dispatch).toHaveBeenCalledWith("setSelectedOrganization", meta);
  });

  it("skips the assistant check when the user has no email", async () => {
    const ctx = context();
    ctx.store.state.userInfo = {};
    expect(await switchOrganizationConfirmed(ctx, meta, target)).toBe("switched");
    expect(assistant.onOrgSwitch).not.toHaveBeenCalled();
  });

  it("changes nothing when the user keeps the unsaved page", async () => {
    vi.mocked(confirmLeave).mockResolvedValue(false);
    const ctx = context();
    expect(await switchOrganizationConfirmed(ctx, meta, target)).toBe("kept");
    expect(ctx.resetStreams).not.toHaveBeenCalled();
    expect(ctx.router.push).not.toHaveBeenCalled();
  });

  it("neither asks nor switches for the org already selected", async () => {
    const ctx = context();
    expect(await switchOrganizationConfirmed(ctx, { identifier: "acme" }, target)).toBe("kept");
    expect(confirmLeave).not.toHaveBeenCalled();
    expect(releaseLeave).not.toHaveBeenCalled();
  });

  it.each([
    ["reloads the page when the repair stays on it", "home", 1],
    ["leaves the reload to the navigation when the repair opens another page", "license", 0],
  ])("%s", async (_title, landsOn, reloads) => {
    const ctx = context();
    ctx.router.currentRoute.value.query = { org_identifier: "old" };
    ctx.router.push.mockImplementation(async () => {
      ctx.router.currentRoute.value = { name: landsOn, query: { org_identifier: "acme" } };
    });
    const before = organizationRepairs.value;
    expect(await switchOrganizationConfirmed(ctx, { identifier: "acme" }, target)).toBe("switched");
    expect(organizationRepairs.value - before).toBe(reloads);
  });

  it("does not reload the page when the repair's navigation is refused", async () => {
    const ctx = context();
    ctx.router.currentRoute.value.query = { org_identifier: "old" };
    ctx.router.push.mockResolvedValue({ failed: true });
    const before = organizationRepairs.value;
    expect(await switchOrganizationConfirmed(ctx, { identifier: "acme" }, target)).toBe("kept");
    expect(organizationRepairs.value).toBe(before);
    expect(releaseLeave).toHaveBeenCalled();
  });

  it("goes on to the target after leaving an org-scoped detail page only when asked to", async () => {
    const plain = context("viewDashboard");
    await switchOrganizationConfirmed(plain, meta, target);
    expect(plain.router.replace).toHaveBeenCalledWith({
      name: "dashboards",
      query: { org_identifier: "_meta" },
    });
    expect(plain.router.push).not.toHaveBeenCalled();
    const follow = context("viewDashboard");
    await switchOrganizationConfirmed(follow, meta, target, { followTarget: true });
    expect(follow.router.push).toHaveBeenCalledWith(target);
  });

  it("lets go of the page's yes when the switch itself is refused", async () => {
    const ctx = context("viewDashboard");
    ctx.router.replace.mockResolvedValue({ failed: true });
    expect(await switchOrganizationConfirmed(ctx, meta, target)).toBe("kept");
    expect(releaseLeave).toHaveBeenCalled();
  });
});
