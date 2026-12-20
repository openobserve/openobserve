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

import { mutationOptions, queryOptions } from "@tanstack/vue-query";
import organizations, {
  type BillingGroupMember,
  type OrgDomainOwnership,
  type OrgDomainRequest,
} from "./organizations";
import billings from "./billings";
import { organizationKeys } from "./organizations.querykeys";
import { MEDIUM_STALE_TIME, NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";

export interface CallerOrganization {
  identifier: string;
  name: string;
  type?: string;
}

/** The caller's own orgs; pages outside MainLayout use it when no org is selected yet. */
export const myOrganizationsQuery = () =>
  queryOptions({
    queryKey: organizationKeys.mine(),
    queryFn: async () => {
      const res = await organizations.list(0, 100, "id", false, "");
      return (res.data as { data: CallerOrganization[] }).data;
    },
    staleTime: NORMAL_STALE_TIME,
  });

// Memory only: settings pages post this object back whole, so a disk copy could overwrite newer server values.
export const orgSettingsQuery = (org: string) =>
  queryOptions({
    queryKey: organizationKeys.settings(org),
    queryFn: async () => {
      try {
        return (await organizations.get_organization_settings(org)).data;
      } catch (e: any) {
        // A role without the settings grant gets 403 for good; cached as "none" so every page load stops asking.
        if (e?.response?.status === 403 || e?.response?.status === 404) return null;
        throw e;
      }
    },
    staleTime: NORMAL_STALE_TIME,
  });

/** Entity counts that move as the user creates things, so shorter than the settings tier. */
export const orgSummaryQuery = (org: string) =>
  queryOptions({
    queryKey: organizationKeys.summary(org),
    queryFn: async () => (await organizations.get_organization_summary(org)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

// `metaOrg` is the org that serves the endpoint, not the one being cleaned up — it is deployment-configurable, so the caller reads it from config.
export const cleanupTasksQuery = (org: string, targetOrg: string, metaOrg = "_meta") =>
  queryOptions({
    queryKey: organizationKeys.cleanupTasks(org, targetOrg),
    // A failed poll must not surface an error; the next tick retries.
    queryFn: (): Promise<any[]> =>
      organizations
        .get_cleanup_tasks(metaOrg, targetOrg)
        .then((res: any) => res.data ?? [])
        .catch(() => []),
    // A live progress poll: a reopened dialog must ask the server, not show the last snapshot.
    staleTime: 0,
  });

export const ingestionTokensQuery = (org: string) =>
  queryOptions({
    queryKey: organizationKeys.ingestionTokens(org),
    queryFn: async () => (await organizations.list_org_ingestion_tokens(org)).data,
    staleTime: NORMAL_STALE_TIME,
  });

export const orgPasscodeQuery = (org: string) =>
  queryOptions({
    queryKey: organizationKeys.passcode(org),
    queryFn: async () => (await organizations.get_organization_passcode(org)).data,
    staleTime: NORMAL_STALE_TIME,
  });

export const orgDomainsQuery = (org: string) =>
  queryOptions({
    queryKey: organizationKeys.domains(org),
    queryFn: async (): Promise<OrgDomainOwnership[]> =>
      (await organizations.list_org_domains(org)).data ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

// On the meta org this lists every org's requests.
export const orgDomainRequestsQuery = (org: string) =>
  queryOptions({
    queryKey: organizationKeys.domainRequests(org),
    queryFn: async (): Promise<OrgDomainRequest[]> =>
      (await organizations.list_org_domain_requests(org)).data ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

export const billingGroupMembersQuery = (org: string) =>
  queryOptions({
    queryKey: organizationKeys.billingGroupMembers(org),
    queryFn: async (): Promise<BillingGroupMember[]> =>
      (await billings.list_billing_group_members(org)).data ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

/** Every org, readable from the meta org only. */
export const adminOrgsQuery = (org: string) =>
  queryOptions({
    queryKey: organizationKeys.adminOrgs(org),
    queryFn: async (): Promise<{ identifier: string; name: string }[]> =>
      (await organizations.get_admin_org(org, { simple: true })).data?.data ?? [],
    staleTime: MEDIUM_STALE_TIME,
  });

// ── Writes ──────────────────────────────────────────────────────────────────

// Callers copy the token list into the store and re-arm row buttons as soon as these resolve.
export const createIngestionTokenMutation = (org: string) =>
  mutationOptions({
    mutationFn: (data: { name: string; description?: string; splunk_token?: boolean }) =>
      organizations.create_org_ingestion_token(org, data),
    meta: {
      invalidates: [organizationKeys.ingestionTokens(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const setIngestionTokenEnabledMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { name: string; enabled: boolean }) =>
      organizations.enable_disable_org_ingestion_token(org, vars.name, vars.enabled),
    meta: {
      invalidates: [organizationKeys.ingestionTokens(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const setIngestionSplunkTokenMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { name: string; action: "generate" | "revoke" }) =>
      organizations.set_org_ingestion_splunk_token(org, vars.name, vars.action),
    meta: {
      invalidates: [organizationKeys.ingestionTokens(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const restoreIngestionTokenMutation = (org: string) =>
  mutationOptions({
    mutationFn: (name: string) => organizations.restore_org_ingestion_token(org, name),
    meta: {
      invalidates: [organizationKeys.ingestionTokens(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const deleteIngestionTokenMutation = (org: string) =>
  mutationOptions({
    mutationFn: (name: string) => organizations.delete_org_ingestion_token(org, name),
    meta: {
      invalidates: [organizationKeys.ingestionTokens(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const resetPasscodeMutation = (org: string) =>
  mutationOptions({
    mutationFn: () => organizations.update_organization_passcode(org),
    meta: { invalidates: [organizationKeys.passcode(org)], silentError: true },
  });

/** Four call sites write this, and MainLayout re-reads the scope on every org switch. */
export const updateOrgSettingsMutation = (org: string) =>
  mutationOptions({
    // Not the selected org: domain management writes the meta org.
    mutationFn: (payload: any) => organizations.post_organization_settings(org, payload),
    // Every call site renders its own success and failure toasts.
    meta: {
      invalidates: [organizationKeys.settings(org)],
      awaitInvalidation: true,
      silentError: true,
    },
  });

export const linkOrgDomainMutation = (org: string) =>
  mutationOptions({
    mutationFn: (domain: string) => organizations.link_org_domain(org, domain),
    meta: { invalidates: [organizationKeys.domains(org)], silentError: true },
  });

export const unlinkOrgDomainMutation = (org: string) =>
  mutationOptions({
    mutationFn: (domain: string) => organizations.unlink_org_domain(org, domain),
    meta: { invalidates: [organizationKeys.domains(org)], silentError: true },
  });

export const verifyOrgDomainMutation = (org: string) =>
  mutationOptions({
    mutationFn: (domain: string) => organizations.verify_org_domain(org, domain),
    meta: { invalidates: [organizationKeys.domains(org)], silentError: true },
  });

export const raiseOrgDomainRequestMutation = (org: string) =>
  mutationOptions({
    mutationFn: (domain: string) => organizations.raise_org_domain_request(org, domain),
    meta: { invalidates: [organizationKeys.domainRequests(org)], silentError: true },
  });

export const decideOrgDomainRequestMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { id: string; approve: boolean; reason: string }) =>
      vars.approve
        ? organizations.approve_org_domain_request(org, vars.id, vars.reason)
        : organizations.reject_org_domain_request(org, vars.id, vars.reason),
    meta: {
      invalidates: [organizationKeys.domainRequests(org), organizationKeys.domains(org)],
      silentError: true,
    },
  });
