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

import i18n from "@/locales";
import type { SecretBackend, SecretItem } from "@/services/secrets";
import type { TranslateFn } from "@/types/i18n";

export const t = ((key: string, params?: Record<string, unknown>) =>
  i18n.global.t(key, params ?? {})) as unknown as TranslateFn;

export function secretItem(over: Partial<SecretItem> = {}): SecretItem {
  return {
    id: "s1",
    name: "pagerduty_routing_key",
    description: "Routing key",
    source: "local",
    backend_id: "",
    locator: "",
    version: "",
    json_key: "",
    allowed_hosts: ["events.pagerduty.com"],
    created_by: "a@example.com",
    updated_by: "a@example.com",
    created_at: 1,
    updated_at: 1,
    has_value: true,
    used_by: { names: [], others: 0 },
    can_use: true,
    ...over,
  };
}

export function backendItem(over: Partial<SecretBackend> = {}): SecretBackend {
  return {
    id: "b1",
    name: "prod_aws",
    provider: "aws",
    auth_mode: "static",
    config: { region: "us-east-1" },
    has_credential: true,
    external_id: "",
    principal_arn: "",
    created_by: "a@example.com",
    updated_by: "a@example.com",
    created_at: 1,
    updated_at: 1,
    ...over,
  };
}
