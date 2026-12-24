// Copyright 2026 OpenObserve Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import {
  hasRef,
  isSingleRef,
  mentionsSecrets,
  REFUSED_FIELD_KEY,
  secretRef,
} from "@/components/secrets/secretRefs";
import { raw, type I18nKey } from "@/types/i18n";

import { PrebuiltConfig, PrebuiltType } from "./types";

/** How a ServiceNow request signs in: a typed Basic header, a password ref or an API key ref. */
export type ServiceNowSignIn = "typed" | "basic" | "api_key";

export interface ServiceNowSignInIssue {
  field: string;
  messageKey: I18nKey;
  params?: Record<string, unknown>;
}

interface SignedParts {
  headers: Record<string, string>;
  metadata: Record<string, string>;
}

const API_KEY_HEADER = "x-sn-apikey";

const SIGN_IN_HEADERS = ["authorization", API_KEY_HEADER];

/** The credential fields each sign-in reads. */
const SIGN_IN_FIELDS: Record<ServiceNowSignIn, readonly string[]> = {
  typed: ["username", "password"],
  basic: ["username", "password"],
  api_key: ["apiKeySecret"],
};

const ALL_SIGN_IN_FIELDS: readonly string[] = ["username", "password", "apiKeySecret"];

const isValidServiceNowIncidentUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);

    // Only allow HTTP/S URLs
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }

    const hostname = parsed.hostname.toLowerCase();
    // Require a host within the service-now.com domain
    // Split hostname and verify the last two parts are exactly "service-now.com"
    if (hostname !== "service-now.com") {
      const parts = hostname.split(".");
      if (
        parts.length < 3 ||
        parts[parts.length - 2] !== "service-now" ||
        parts[parts.length - 1] !== "com"
      ) {
        return false;
      }
    }

    // Require the incident table API path
    if (!parsed.pathname.startsWith("/api/now/table/incident")) {
      return false;
    }

    return true;
  } catch {
    // If URL parsing fails, the URL is not valid
    return false;
  }
};

const text = (value: unknown): string => String(value ?? "").trim();

export const isServiceNowApiKeyHeader = (name: string): boolean =>
  name.trim().toLowerCase() === API_KEY_HEADER;

/** The sign-in a request uses; without the secret store it is always the typed one. [pure] */
export const servicenowSignIn = (
  credentials: Record<string, unknown>,
  storeSignIn: boolean,
): ServiceNowSignIn => {
  if (!storeSignIn) return "typed";
  if (credentials.authMethod === "api_key") return "api_key";
  return mentionsSecrets(text(credentials.password)) ? "basic" : "typed";
};

/** Whether the server says what to check when ServiceNow refuses this sign-in. [pure] */
export const servicenowExplains = (signIn: ServiceNowSignIn, statusCode?: number): boolean =>
  signIn !== "typed" && [401, 403, 429].includes(statusCode ?? 0);

/** Whether `field` is read by this sign-in; fields unrelated to signing in always are. [pure] */
export const servicenowUsesField = (signIn: ServiceNowSignIn, field: string): boolean =>
  !ALL_SIGN_IN_FIELDS.includes(field) || SIGN_IN_FIELDS[signIn].includes(field);

const basicIssues = (username: string, password: string): ServiceNowSignInIssue[] => {
  const issues: ServiceNowSignInIssue[] = [];
  if (!hasRef(password)) {
    issues.push({
      field: "password",
      messageKey: "secrets.ref.error.refTypo",
      params: { example: secretRef("NAME") },
    });
  } else if (!isSingleRef(password)) {
    issues.push({
      field: "password",
      messageKey: "alerts.prebuiltDestinations.servicenowSecretAlone",
    });
  }
  if (mentionsSecrets(username)) {
    issues.push({ field: "username", messageKey: REFUSED_FIELD_KEY });
  } else if (username.includes(":")) {
    issues.push({
      field: "username",
      messageKey: "alerts.prebuiltDestinations.servicenowUsernameColon",
    });
  }
  return issues;
};

/** The sign-in fields the server would refuse, beyond the plain required checks. [pure] */
export const servicenowSignInIssues = (
  signIn: ServiceNowSignIn,
  credentials: Record<string, unknown>,
): ServiceNowSignInIssue[] => {
  switch (signIn) {
    case "typed":
      return [];
    case "basic":
      return basicIssues(text(credentials.username), text(credentials.password));
    case "api_key":
      return isSingleRef(text(credentials.apiKeySecret))
        ? []
        : [
            {
              field: "apiKeySecret",
              messageKey: "alerts.prebuiltDestinations.servicenowSecretRequired",
            },
          ];
  }
};

const signInParts = (
  signIn: ServiceNowSignIn,
  credentials: Record<string, unknown>,
): SignedParts => {
  switch (signIn) {
    case "typed": {
      const { username, password } = credentials;
      if (!username || !password) return { headers: {}, metadata: {} };
      return {
        headers: { Authorization: `Basic ${btoa(`${username}:${password}`)}` },
        metadata: {},
      };
    }
    case "basic":
      return {
        headers: {},
        metadata: {
          servicenow_auth: "basic",
          servicenow_username: text(credentials.username),
          servicenow_password: text(credentials.password),
        },
      };
    case "api_key":
      return {
        headers: { [API_KEY_HEADER]: text(credentials.apiKeySecret) },
        metadata: { servicenow_auth: "api_key" },
      };
  }
};

/** `request` with this sign-in added; a secret sign-in also drops any other sign-in header. [pure] */
export const servicenowMergeSignIn = (
  signIn: ServiceNowSignIn,
  credentials: Record<string, unknown>,
  request: SignedParts,
): SignedParts => {
  const parts = signInParts(signIn, credentials);
  const kept = Object.entries(request.headers).filter(
    ([name]) => signIn === "typed" || !SIGN_IN_HEADERS.includes(name.trim().toLowerCase()),
  );
  return {
    headers: { ...Object.fromEntries(kept), ...parts.headers },
    metadata: { ...request.metadata, ...parts.metadata },
  };
};

/** The sign-in fields of a saved destination; one without `servicenow_auth` opens as basic. [pure] */
export const servicenowSavedCredentials = (
  metadata: Record<string, unknown>,
  headers: Record<string, string>,
): Record<string, string> => {
  if (metadata.servicenow_auth === "api_key") {
    const saved = Object.entries(headers).find(([name]) => isServiceNowApiKeyHeader(name));
    return { authMethod: "api_key", apiKeySecret: saved?.[1] ?? "" };
  }
  if (metadata.servicenow_auth !== "basic") return { authMethod: "basic" };
  return {
    authMethod: "basic",
    username: text(metadata.servicenow_username),
    password: text(metadata.servicenow_password),
  };
};

/**
 * ServiceNow prebuilt destination configuration
 * Creates incidents via ServiceNow Table API
 */
export const servicenowTemplate = {
  name: "prebuilt_servicenow",
  body: JSON.stringify(
    {
      short_description: "OpenObserve [{alert_status}]: {alert_name}",
      description:
        "Alert Details:\n\nStream: {stream_name}\nType: {stream_type}\nCount: {alert_count}\nThreshold: {alert_operator} {alert_threshold}\nTime: {alert_time}\n\nView in OpenObserve: {alert_url}",
      category: "Software",
      subcategory: "Operating System",
      urgency: "2",
      impact: "2",
      priority: "2",
      assignment_group: "{credential_assignmentGroup}",
      caller_id: "openobserve",
      contact_type: "alert",
      work_notes: "Incident created automatically by OpenObserve alert system",
    },
    null,
    2,
  ),
  type: "http" as const,
  isDefault: false,
};

export const servicenowConfig: PrebuiltConfig = {
  templateName: "prebuilt_servicenow",
  templateBody: servicenowTemplate.body,
  headers: {
    "Content-Type": "application/json",
    Accept: "application/json",
  },
  method: "post",
  credentialFields: [
    {
      key: "instanceUrl",
      labelKey: "alerts.prebuiltDestinations.servicenowInstanceUrl",
      type: "text",
      required: true,
      hint: raw("https://your-instance.service-now.com/api/now/table/incident"),
      validator: (url: string) =>
        isValidServiceNowIncidentUrl(url) || {
          key: "alerts.prebuiltDestinations.servicenowInstanceUrlFormat",
        },
    },
    {
      key: "username",
      labelKey: "common.username",
      type: "text",
      required: true,
      hintKey: "alerts.prebuiltDestinations.servicenowUsernameHelp",
      validator: (value: string) =>
        value.trim().length > 0 || {
          key: "alerts.prebuiltDestinations.usernameRequired",
        },
    },
    {
      key: "password",
      labelKey: "common.password",
      type: "password",
      required: true,
      hintKey: "alerts.prebuiltDestinations.servicenowPasswordHelp",
      validator: (value: string) =>
        value.trim().length > 0 || {
          key: "alerts.prebuiltDestinations.passwordRequired",
        },
    },
    {
      key: "authMethod",
      labelKey: "alerts.prebuiltDestinations.servicenowSignIn",
      type: "select",
      required: false,
      defaultValue: "basic",
    },
    {
      key: "apiKeySecret",
      labelKey: "alerts.prebuiltDestinations.servicenowSignInApiKey",
      type: "password",
      required: false,
    },
    {
      key: "assignmentGroup",
      labelKey: "alerts.prebuiltDestinations.servicenowAssignmentGroup",
      type: "text",
      required: false,
      hintKey: "alerts.prebuiltDestinations.servicenowAssignmentGroupHelp",
      persistInMetadata: true,
      // Without a value the template would send its own placeholder as the group.
      defaultValue: "",
    },
    {
      key: "resolutionCode",
      labelKey: "alerts.prebuiltDestinations.servicenowResolutionCode",
      type: "text",
      required: false,
      hintKey: "alerts.prebuiltDestinations.servicenowResolutionCodeHelp",
      persistInMetadata: true,
    },
  ],
};

import servicenowLogo from "@/assets/images/alerts/destinations/servicenow.png";

export const servicenowDestinationType: PrebuiltType = {
  id: "servicenow",
  name: raw("ServiceNow"),
  descriptionKey: "alert_destinations.prebuilt.servicenowDescription",
  icon: "servicenow",
  image: servicenowLogo,
  popular: true,
  category: "incident",
};
