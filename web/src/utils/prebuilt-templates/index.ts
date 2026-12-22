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

/**
 * Prebuilt alert destination templates and configurations
 * Provides predefined templates for popular platforms with simplified setup
 */

// Types
export * from "./types";

// Template configurations
export { slackTemplate, slackConfig, slackDestinationType, slackAppDestinationTile } from "./slack";
export { discordTemplate, discordConfig, discordDestinationType } from "./discord";
export { msteamsTemplate, msteamsConfig, msteamsDestinationType } from "./msteams";
export { pagerdutyTemplate, pagerdutyConfig, pagerdutyDestinationType } from "./pagerduty";
export { servicenowTemplate, servicenowConfig, servicenowDestinationType } from "./servicenow";
export { emailTemplate, emailConfig, emailDestinationType } from "./email";
export { opsgenieTemplate, opsgenieConfig, opsgenieDestinationType } from "./opsgenie";
export { jiraTemplate, jiraConfig, jiraDestinationType } from "./jira";
export { keptMetadata, PREBUILT_FORM_METADATA } from "@/utils/destinationMetadata";

import { slackAppDestinationTile, slackConfig, slackDestinationType } from "./slack";
import { discordConfig, discordDestinationType } from "./discord";
import { msteamsConfig, msteamsDestinationType } from "./msteams";
import {
  pagerdutyConfig,
  pagerdutyDestinationType,
  PAGERDUTY_EU_EVENTS_URL,
  PAGERDUTY_US_EVENTS_URL,
} from "./pagerduty";
import { servicenowConfig, servicenowDestinationType } from "./servicenow";
import { emailConfig, emailDestinationType } from "./email";
import { opsgenieConfig, opsgenieDestinationType } from "./opsgenie";
import type { I18nKey } from "@/types/i18n";
import {
  jiraAuthorization,
  jiraBaseUrl,
  jiraConfig,
  jiraDestinationType,
  jiraMetadata,
} from "./jira";
import { DestinationTile, PrebuiltConfig, PrebuiltType, PrebuiltTypeId } from "./types";

/**
 * All available prebuilt destination types
 */
// No `as PrebuiltType` casts here — a cast would silence the I18nText check on
// `description` and let untranslated copy through.
export const PREBUILT_DESTINATION_TYPES: PrebuiltType[] = [
  slackDestinationType,
  discordDestinationType,
  msteamsDestinationType,
  emailDestinationType,
  pagerdutyDestinationType,
  opsgenieDestinationType,
  servicenowDestinationType,
  jiraDestinationType,
];

const SHORT_KEYS: Record<PrebuiltTypeId, I18nKey> = {
  slack: "slackApp.destination.postOnly",
  discord: "alert_destinations.prebuilt.chatPostsShort",
  msteams: "alert_destinations.prebuilt.chatPostsShort",
  email: "alert_destinations.prebuilt.emailShort",
  pagerduty: "alert_destinations.prebuilt.pageOnCallShort",
  opsgenie: "alert_destinations.prebuilt.pageOnCallShort",
  servicenow: "alert_destinations.prebuilt.servicenowShort",
  jira: "alert_destinations.prebuilt.jiraShort",
};

/** Unavailable Slack apps remain discoverable beside the selectable webhook. */
export function destinationTypeTiles(slackApp: boolean): DestinationTile[] {
  const prebuilt: DestinationTile[] = PREBUILT_DESTINATION_TYPES.map((type) => ({
    id: type.id,
    name: type.name,
    descriptionKey: type.descriptionKey,
    shortKey: type.shortKey ?? SHORT_KEYS[type.id],
    icon: type.icon,
    image: type.image,
  }));
  const webhook = prebuilt.find((tile) => tile.id === "slack");
  return webhook ? [{ ...slackAppDestinationTile, disabled: !slackApp }, ...prebuilt] : prebuilt;
}

/**
 * Configuration mapping for all prebuilt destination types
 */
export const PREBUILT_CONFIGS: Record<string, PrebuiltConfig> = {
  slack: slackConfig,
  discord: discordConfig,
  msteams: msteamsConfig,
  pagerduty: pagerdutyConfig,
  servicenow: servicenowConfig,
  email: emailConfig,
  opsgenie: opsgenieConfig,
  jira: jiraConfig,
};

/**
 * Get configuration for a specific prebuilt destination type
 */
export function getPrebuiltConfig(type: string): PrebuiltConfig | null {
  return PREBUILT_CONFIGS[type] || null;
}

/**
 * Check if a destination type is prebuilt
 */
export function isPrebuiltType(type: string): boolean {
  return type in PREBUILT_CONFIGS;
}

/**
 * Prebuilt type the server treats a destination as (`src/core/src/alerts/destinations.rs`), never guessed from its URL.
 */
export function detectPrebuiltType(destination: any): PrebuiltTypeId | null {
  if (destination.type === "email") {
    // prebuilt_default is the built-in card every kind falls back to, not the prebuilt email.
    const template: string | undefined = destination.template;
    return template?.startsWith("prebuilt_") && template !== "prebuilt_default" ? "email" : null;
  }
  const type = destination.destination_type_name;
  return type && isPrebuiltType(type) ? (type as PrebuiltTypeId) : null;
}

/**
 * Get all prebuilt destination types grouped by category
 */
export function getPrebuiltTypesByCategory() {
  const categories = {
    messaging: PREBUILT_DESTINATION_TYPES.filter((t) => t.category === "messaging"),
    incident: PREBUILT_DESTINATION_TYPES.filter((t) => t.category === "incident"),
    email: PREBUILT_DESTINATION_TYPES.filter((t) => t.category === "email"),
    custom: [],
  };
  return categories;
}

/**
 * Get popular prebuilt destination types (for prioritized display)
 */
export function getPopularPrebuiltTypes(): PrebuiltType[] {
  return PREBUILT_DESTINATION_TYPES.filter((t) => t.popular);
}

/**
 * Generate URL for prebuilt destination based on credentials
 */
export function generateDestinationUrl(type: string, credentials: Record<string, any>): string {
  if (!credentials) {
    console.error("generateDestinationUrl: credentials is null or undefined");
    return "";
  }

  switch (type) {
    case "slack":
    case "discord":
    case "msteams":
      return credentials.webhookUrl || "";
    case "servicenow":
      return credentials.instanceUrl || "";
    case "jira":
      return jiraBaseUrl(credentials.url);
    case "pagerduty":
      return credentials.euRegion ? PAGERDUTY_EU_EVENTS_URL : PAGERDUTY_US_EVENTS_URL;
    case "opsgenie":
      return credentials.euRegion
        ? "https://api.eu.opsgenie.com/v2/alerts"
        : "https://api.opsgenie.com/v2/alerts";
    case "email":
      return ""; // Email doesn't use URL
    default:
      return "";
  }
}

/**
 * Generate headers for prebuilt destination based on credentials
 */
export function generateDestinationHeaders(
  type: string,
  credentials: Record<string, any>,
): Record<string, string> {
  const config = getPrebuiltConfig(type);
  if (!config) return {};

  const headers = { ...config.headers };

  // Add dynamic headers based on credentials
  switch (type) {
    case "pagerduty":
      // PagerDuty Events API v2 reads the integration key from the request body
      // (`routing_key`), NOT from any header. The key is carried in destination
      // metadata (see generatePrebuiltMetadata) so the server can substitute it
      // into the template body at send time.
      break;
    case "opsgenie":
      if (credentials.apiKey) {
        headers["Authorization"] = `GenieKey ${credentials.apiKey}`;
      }
      break;
    case "jira":
      if (String(credentials.token ?? "").trim()) {
        headers["Authorization"] = jiraAuthorization(credentials);
      }
      break;
    case "servicenow":
      // Note: Basic auth credentials are passed separately to backend for secure handling
      // Backend will encode credentials and add Authorization header
      // DO NOT encode credentials on frontend for security reasons
      break;
  }

  return headers;
}

// Same host rule as the server's teams_format_for_url.
const TEAMS_MESSAGE_CARD_URL = /^https?:\/\/(outlook|webhook)\.office\.com(\/|$)/i;
const SAME_NAME_CHANNELS = ["slack", "email", "discord", "pagerduty", "opsgenie", "servicenow"];

export function templateChannelFor(type: string, url: string): string {
  if (type === "msteams") {
    return TEAMS_MESSAGE_CARD_URL.test(url) ? "teams_messagecard" : "teams_adaptivecard";
  }
  return SAME_NAME_CHANNELS.includes(type) ? type : "webhook";
}

/**
 * Generate destination metadata (bare template variables) for a prebuilt type.
 *
 * These keys are substituted into the template body server-side by the alert
 * engine's endpoint-metadata substitution (each `{key}` in the template body is
 * replaced by the matching metadata value at send time). Use this for values
 * that must appear inside the request body — e.g. PagerDuty's `routing_key`,
 * which the Events API v2 requires in the payload rather than a header.
 */
export function generatePrebuiltMetadata(
  type: string,
  credentials: Record<string, any>,
): Record<string, string> {
  const metadata: Record<string, string> = {};

  switch (type) {
    case "pagerduty":
      // routing_key = PagerDuty integration key (required in the body).
      if (credentials.integrationKey) {
        metadata["routing_key"] = credentials.integrationKey;
      }
      if (credentials.severity) {
        metadata["severity"] = credentials.severity;
      }
      // PagerDuty requires a non-empty `source` in the payload.
      metadata["source"] = "openobserve";
      break;
    case "jira":
      return jiraMetadata(credentials);
  }

  return metadata;
}
