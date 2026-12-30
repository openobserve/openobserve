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

import { shallowRef } from "vue";
import BillingService from "@/services/billings";

export interface BillingFacts {
  org: string;
  /** The payment provider Billing.vue shows its tabs for; empty when the org has none. */
  provider: string;
}

const facts = shallowRef<BillingFacts | null>(null);
let requested = "";

/** Null until `loadBillingFacts` answers for an org. */
export const readBillingFacts = (): BillingFacts | null => facts.value;

/** Reads the subscription once per org; a refusal answers no provider, any other failure is retried. */
export async function loadBillingFacts(org: string): Promise<void> {
  if (!org || requested === org) return;
  requested = org;
  let provider = "";
  let failed = false;
  try {
    const res = await BillingService.list_subscription(org);
    provider = String(res.data?.provider ?? "");
  } catch (error) {
    const status = (error as { response?: { status?: number } })?.response?.status;
    failed = status !== 401 && status !== 403;
  }
  if (requested !== org) return;
  if (failed) requested = "";
  else facts.value = { org, provider };
}
