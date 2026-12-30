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

import { isNavigationFailure, type RouteLocationRaw, type Router } from "vue-router";
import { ref } from "vue";
import type { Store } from "vuex";
import { confirmLeave, releaseLeave } from "@/lib/forms/SaveBar/useLeaveGuard";
import { orgSwitchListRoute, orgSwitchPending } from "@/utils/orgScopedRoutes";
import { useLocalOrganization } from "@/utils/zincutils";

/** Counts repaired switches. Part of the page's key, as a repair must reload the page though the org stays the same. */
export const organizationRepairs = ref(0);

export interface OrganizationSwitchContext {
  store: Store<any>;
  router: Router;
  /** `resetStreams` of the caller's `useStreams`. */
  resetStreams: () => void;
}

/** The switcher option for an organization; `label` stays the real name, as the delete-confirm gate matches it. */
export function toOrganizationOption(org: Record<string, any>, userEmail: string) {
  return {
    label: org.name,
    id: org.id,
    identifier: org.identifier,
    user_email: userEmail,
    ingest_threshold: org.ingest_threshold,
    search_threshold: org.search_threshold,
    subscription_type: org.CustomerBillingObj?.subscription_type ?? "",
    status: org.status,
    note: org.CustomerBillingObj?.note ?? "",
    created_at: org.created_at,
  };
}

/** True when picking `identifier` changes nothing; a URL still on another organization is a stuck switch to repair. */
function isCurrentOrganization(
  { store, router }: Pick<OrganizationSwitchContext, "store" | "router">,
  identifier?: string,
): boolean {
  if (identifier !== store.state.selectedOrganization?.identifier) return false;
  const param = router.currentRoute.value.query.org_identifier;
  const urlOrg = Array.isArray(param) ? param[0] : param;
  return !identifier || !urlOrg || urlOrg === identifier;
}

/**
 * Selects `org` and goes to `target`, or to the list of a page whose id belongs to the organization being left.
 * Resolves false when nothing changed. Every switch control calls this, so none can keep the old organization's cached data.
 */
export async function switchOrganization(
  { store, router, resetStreams }: OrganizationSwitchContext,
  org: { identifier?: string; [key: string]: unknown },
  target: RouteLocationRaw,
): Promise<boolean> {
  const { name, query } = router.currentRoute.value;
  const listRoute = orgSwitchListRoute(name, query);
  const repairing =
    org.identifier === store.state.selectedOrganization?.identifier &&
    !isCurrentOrganization({ store, router }, org.identifier);
  if (listRoute) {
    if (isCurrentOrganization({ store, router }, org.identifier)) return false;
    // Left before anything resets: the page's id is org-scoped and would fail to load in the new organization.
    orgSwitchPending.value = true;
    const failure = await router
      .replace({ name: listRoute, query: { org_identifier: org.identifier } })
      .finally(() => {
        orgSwitchPending.value = false;
      });
    // A page that refused the leave, such as a declined unsaved-changes prompt, keeps the user where they are.
    if (isNavigationFailure(failure)) return false;
  }
  resetStreams();
  store.dispatch("logs/resetLogs");
  store.dispatch("setIsDataIngested", false);
  let reloadPage = false;
  if (!listRoute) {
    const navigation = router.push(target);
    if (repairing) {
      // The reloaded page may read its org from the URL, so the URL has to be right first.
      if (isNavigationFailure(await navigation)) return false;
      reloadPage = router.currentRoute.value.name === name;
    }
  }
  useLocalOrganization(org);
  store.dispatch("setSelectedOrganization", { ...org });
  if (reloadPage) organizationRepairs.value++;
  return true;
}

/** Lets running assistant answers settle before an org switch; "cancel" keeps the user in the current org. */
async function settleAssistantForSwitch(
  store: Store<any>,
  next: string | undefined,
): Promise<"proceed" | "cancel"> {
  const email = store.state.userInfo?.email;
  if (!next || next === store.state.selectedOrganization?.identifier || !email) return "proceed";
  // A chunk that fails to load after a deploy must not strand the caller on an org the store never took.
  try {
    const [{ assistantLifecycle }, { computeUserOrgKey }] = await Promise.all([
      import("@/composables/assistant"),
      import("@/utils/userOrgKey"),
    ]);
    const userOrgKey = await computeUserOrgKey(email, next);
    const invoker = document.querySelector<HTMLElement>(
      '[data-test="navbar-organizations-select-trigger"]',
    );
    return await assistantLifecycle.onOrgSwitch({ org: next, userOrgKey }, { invoker });
  } catch {
    return "proceed";
  }
}

export type ConfirmedSwitch = "switched" | "cancelled" | "kept";

/**
 * The header switcher's whole flow: assistant check, unsaved-changes prompt, then the switch.
 * `followTarget` also opens `target` when the switch left an org-scoped detail page for its list.
 */
export async function switchOrganizationConfirmed(
  ctx: OrganizationSwitchContext,
  org: { identifier?: string; [key: string]: unknown },
  target: RouteLocationRaw,
  { followTarget = false }: { followTarget?: boolean } = {},
): Promise<ConfirmedSwitch> {
  const { store, router } = ctx;
  if ((await settleAssistantForSwitch(store, org.identifier)) === "cancel") return "cancelled";
  // Re-picking the current org switches nothing, so it must not ask to discard the page's edits.
  if (isCurrentOrganization({ store, router }, org.identifier)) return "kept";
  // Asked before anything is committed: the switch unmounts the page, and its edits cannot be brought back.
  if (!(await confirmLeave())) return "kept";
  const { name, query } = router.currentRoute.value;
  const leavesDetail = !!orgSwitchListRoute(name, query);
  if (!(await switchOrganization(ctx, org, target))) {
    releaseLeave();
    return "kept";
  }
  if (followTarget && leavesDetail) void router.push(target);
  return "switched";
}
