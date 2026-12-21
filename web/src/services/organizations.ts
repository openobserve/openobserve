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

import http from "./http";
import analytics from "./product_analytics";
import { dropInviteProof, heldInviteProof } from "@/utils/inviteProof";

// verification_state: 0 pending, 1 verified, 2 failed; failure reason: 0 record missing, 1 value mismatch, 2 DNS failure.
export interface OrgDomainOwnership {
  id: string;
  org_id: string;
  domain: string;
  verification_token: string;
  verification_state: 0 | 1 | 2;
  verification_failure_reason: 0 | 1 | 2 | null;
  verified_at: number | null;
  last_checked_at: number | null;
  created_at: number;
  updated_at: number;
  /** Linked by an approved link request instead of a DNS record, so it is never re-verified. */
  meta_mapped: boolean;
}

// status: 0 pending, 1 approved, 2 rejected.
export interface OrgDomainRequest {
  id: string;
  org_id: string;
  domain: string;
  created_at: number;
  updated_at: number;
  requested_by: string;
  answered_by: string | null;
  status: 0 | 1 | 2;
  reason: string | null;
}

export interface OrgDomainMapping {
  domain: string;
  org_id: string;
  base_role: string;
  role_claim_name?: string | null;
  create_missing_roles: boolean;
}

export interface BillingGroupMember {
  member_org_id: string;
  member_org_name: string;
}

const organizations = {
  os_list: (
    page_num: number,
    page_size: number,
    sort_by: string,
    desc: boolean,
    name: string,
    _org_identifier: string,
  ) => {
    return http().get(
      `/api/organizations?page_num=${page_num}&page_size=${page_size}&sort_by=${sort_by}&desc=${desc}&name=${name}`,
    );
  },
  list: (page_num: number, page_size: number, sort_by: string, desc: boolean, name: string) => {
    return http().get(
      `/api/organizations?page_num=${page_num}&page_size=${page_size}&sort_by=${sort_by}&desc=${desc}&name=${name}`,
    );
  },
  create: (data: any) => {
    return http()
      .post("/api/organizations", data)
      .then((res) => {
        analytics.track("organization_created");
        return res;
      });
  },
  add_members: (data: any, orgIdentifier: string) => {
    return http()
      .post(`api/${orgIdentifier}/invites`, data)
      .then((res) => {
        const invited = data?.invites?.length ?? 0;
        const count = invited - (res.data?.data?.invalid_members?.length ?? 0);
        if (count > 0) analytics.track("user_invited", { count });
        return res;
      });
  },
  revoke_invite: (orgIdentifier: string, token: string) => {
    return http().delete(`api/${orgIdentifier}/invites/${token}`);
  },
  process_subscription: (s: string, action: string, orgIdentifier: string) => {
    const proof = heldInviteProof(s);
    const body = proof ? { accept_proof: proof } : {};
    // The page shows the refusal itself, so a 403 for an unusable invite is not an access error.
    return http()
      .put(`api/${orgIdentifier}/member_subscription/${s}?action=${action}`, body, {
        skipAccessToast: true,
      })
      .then((res) => {
        if (proof && res.status === 200) dropInviteProof();
        return res;
      });
  },
  decline_subscription: (s: string) => {
    return http().delete(`api/invites/${s}`, { skipAccessToast: true });
  },
  get_associated_members: (orgIdentifier: string) => {
    return http().get(`api/${orgIdentifier}/organizations/associated_members`);
  },
  update_member_role: (data: any, orgIdentifier: string) => {
    return http().put(`api/${orgIdentifier}/users/${data.email}`, data);
  },
  verify_identifier: (name: string) => {
    return http().get(`api/organizations/verify_identifier/${name}`);
  },
  get_organization_passcode: (orgIdentifier: string) => {
    return http().get(`/api/${orgIdentifier}/passcode`);
  },
  update_organization_passcode: (orgIdentifier: string) => {
    return http()
      .put(`api/${orgIdentifier}/passcode`, {})
      .then((res) => {
        analytics.track("ingestion_passcode_regenerated");
        return res;
      });
  },
  get_organization_summary: (orgIdentifier: string) => {
    return http().get(`/api/${orgIdentifier}/summary`);
  },
  get_organization_settings: (orgIdentifier: string) => {
    return http().get(`/api/${orgIdentifier}/settings`);
  },
  post_organization_settings: (orgIdentifier: string, data: any) => {
    return http().post(`/api/${orgIdentifier}/settings`, data);
  },
  list_org_domains: (orgIdentifier: string) => {
    return http().get(`/api/${orgIdentifier}/settings/domains`);
  },
  link_org_domain: (orgIdentifier: string, domain: string) => {
    return http().post(`/api/${orgIdentifier}/settings/domains`, { domain });
  },
  unlink_org_domain: (orgIdentifier: string, domain: string) => {
    return http().delete(`/api/${orgIdentifier}/settings/domains/${encodeURIComponent(domain)}`);
  },
  verify_org_domain: (orgIdentifier: string, domain: string) => {
    return http().post(
      `/api/${orgIdentifier}/settings/domains/verify/${encodeURIComponent(domain)}`,
      {},
    );
  },
  list_org_domain_requests: (orgIdentifier: string) => {
    return http().get(`/api/${orgIdentifier}/settings/domains/requests`);
  },
  raise_org_domain_request: (orgIdentifier: string, domain: string) => {
    return http().post(`/api/${orgIdentifier}/settings/domains/requests`, { domain });
  },
  approve_org_domain_request: (orgIdentifier: string, id: string, reason: string) => {
    return http().post(
      `/api/${orgIdentifier}/settings/domain/request/${encodeURIComponent(id)}/approve`,
      { reason },
    );
  },
  reject_org_domain_request: (orgIdentifier: string, id: string, reason: string) => {
    return http().post(
      `/api/${orgIdentifier}/settings/domain/request/${encodeURIComponent(id)}/reject`,
      { reason },
    );
  },
  get_admin_org: (orgIdentifier: string, options?: { simple: boolean }) => {
    const query = options?.simple ? "&simple=true" : "";
    return http().get(`/api/${orgIdentifier}/organizations?page_size=1000000${query}`);
  },
  extend_trial_period: (orgIdentifier: string, data: any) => {
    return http().put(`/api/${orgIdentifier}/extend_trial_period`, data);
  },
  // `limit` is the pool's new ceiling, not an increment. `pool` is a
  // TrialQuotaPool key: "ai_credits" | "synthetics_browser_steps" |
  // "synthetics_protocol_steps".
  set_quota_usage_limit: (
    orgIdentifier: string,
    pool: string,
    data: { org_id: string; limit: number; force?: boolean },
  ) => {
    return http().put(`/api/${orgIdentifier}/quota/${pool}/usage_limit`, data);
  },
  rename_organization: (orgIdentifier: string, newOrgName: string) => {
    return http().put(`/api/${orgIdentifier}/rename`, {
      new_name: newOrgName,
    });
  },
  create_external_contract: (orgIdentifier: string, data: any) => {
    return http().post(`/api/${orgIdentifier}/external_contract`, data);
  },
  extend_external_contract: (orgIdentifier: string, data: any) => {
    return http().put(`/api/${orgIdentifier}/external_contract`, data);
  },
  revoke_external_contract: (orgIdentifier: string, targetOrgId: string) => {
    return http().delete(`/api/${orgIdentifier}/external_contract/${targetOrgId}`);
  },
  sync_org_contract: (orgIdentifier: string, targetOrgId: string) => {
    return http().post(`/api/${orgIdentifier}/contracts/${targetOrgId}/sync`);
  },
  get_contract_sync_status: (orgIdentifier: string) => {
    return http().get(`/api/${orgIdentifier}/contracts/status`);
  },
  list_contract_invoices: (orgIdentifier: string, targetOrgId: string) => {
    return http().get(`/api/${orgIdentifier}/contracts/${targetOrgId}/invoices`);
  },
  resend_contract_invoice: (orgIdentifier: string, targetOrgId: string, invoiceId: string) => {
    return http().post(
      `/api/${orgIdentifier}/contracts/${targetOrgId}/invoices/${encodeURIComponent(invoiceId)}/resend`,
    );
  },

  get_cleanup_tasks: (metaOrg: string, targetOrgId: string) => {
    return http().get(`/api/${metaOrg}/org_cleanup_tasks/${targetOrgId}`);
  },
  delete_org: (orgIdentifier: string) => {
    return http().delete(`/api/${orgIdentifier}/organizations`);
  },
  resurrect_org: (metaOrg: string, targetOrg: string) => {
    return http().post(`/api/${metaOrg}/organizations/${targetOrg}/resurrect`);
  },
  block_org: (metaOrg: string, targetOrg: string) => {
    return http().post(`/api/${metaOrg}/organizations/${targetOrg}/block`);
  },
  unblock_org: (metaOrg: string, targetOrg: string) => {
    return http().post(`/api/${metaOrg}/organizations/${targetOrg}/unblock`);
  },

  // Org ingestion tokens
  list_org_ingestion_tokens: (orgIdentifier: string) => {
    return http().get(`/api/${orgIdentifier}/ingestion-tokens`);
  },
  create_org_ingestion_token: (
    orgIdentifier: string,
    data: { name: string; description?: string; splunk_token?: boolean },
  ) => {
    return http()
      .post(`/api/${orgIdentifier}/ingestion-tokens`, data)
      .then((res) => {
        analytics.track("ingestion_token_created");
        return res;
      });
  },
  enable_disable_org_ingestion_token: (orgIdentifier: string, name: string, enabled: boolean) => {
    return http().patch(`/api/${orgIdentifier}/ingestion-tokens/${encodeURIComponent(name)}`, {
      enabled,
    });
  },
  set_org_ingestion_splunk_token: (
    orgIdentifier: string,
    name: string,
    action: "generate" | "revoke",
  ) => {
    return http().patch(`/api/${orgIdentifier}/ingestion-tokens/${encodeURIComponent(name)}`, {
      splunk_token: action,
    });
  },
};

export default organizations;
