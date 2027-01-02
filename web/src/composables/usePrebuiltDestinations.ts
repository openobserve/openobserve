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

import appConfig from "@/aws-exports";
import { saveDestinationMutation } from "@/services/alert_destination.queries";
import { useMutation } from "@tanstack/vue-query";
import { ref, computed, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

// Services
import alertDestinationService, { type JiraTestIssueResponse } from "@/services/alert_destination";
import templatesService from "@/services/alert_templates";

// Types and configurations
import {
  PREBUILT_DESTINATION_TYPES,
  getPrebuiltConfig,
  isPrebuiltType,
  detectPrebuiltType,
  generateDestinationUrl,
  generateDestinationHeaders,
  generatePrebuiltMetadata,
  templateChannelFor,
  getPopularPrebuiltTypes,
  getPrebuiltTypesByCategory,
} from "@/utils/prebuilt-templates";
import { jiraKeepsSavedToken, jiraSetupRequest } from "@/utils/prebuilt-templates/jira";
import {
  servicenowExplains,
  servicenowMergeSignIn,
  servicenowSignIn,
  servicenowSignInIssues,
  servicenowUsesField,
} from "@/utils/prebuilt-templates/servicenow";

/**
 * System Templates Architecture:
 * - Templates are managed by the backend (src/config/src/prebuilt_loader.rs)
 * - Frontend fetches templates via GET /api/{org}/alerts/templates/system/prebuilt
 * - Templates are cached in memory to avoid repeated API calls
 * - Fallback templates in PrebuiltConfig are used only if backend fetch fails
 */
const systemTemplatesCache = ref<Map<string, any>>(new Map());

import type {
  ValidationResult,
  TestResult,
  PrebuiltTypeId,
} from "@/utils/prebuilt-templates/types";
import type { Destination, DestinationPayload, Template } from "@/ts/interfaces/alert";

// Store
import { useStore } from "vuex";
import { toast } from "@/lib/feedback/Toast/useToast";
import { hasRef, refErrorText, refusedFieldText } from "@/components/secrets/secretRefs";
import { isAuthzOutageError } from "@/utils/authzOutage";

const holdsRef = (value: unknown): boolean => typeof value === "string" && hasRef(value);

const enterpriseSignIn = (credentials: Record<string, unknown>) =>
  servicenowSignIn(credentials, appConfig.isEnterprise === "true");

const signServiceNow = (
  credentials: Record<string, unknown>,
  request: { headers: Record<string, string>; metadata: Record<string, string> },
) => servicenowMergeSignIn(enterpriseSignIn(credentials), credentials, request);

export interface SlackSetupMetadata {
  setup_method: "oauth" | "manifest" | "webhook";
  slack_team_id?: string;
  slack_team_name?: string;
  slack_channel_id?: string;
  slack_app_name?: string;
}

const persistedCredentialMetadata = (
  type: string,
  credentials: Record<string, unknown>,
): Record<string, string> => {
  const fields = getPrebuiltConfig(type)?.credentialFields ?? [];
  const metadata: Record<string, string> = {};

  for (const field of fields) {
    if (field.persistInMetadata !== true) continue;
    const value = credentials[field.key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    metadata[`credential_${field.key}`] = String(value);
  }

  return metadata;
};

const persistedCredentialDefaults = (type: string): Record<string, string> => {
  const fields = getPrebuiltConfig(type)?.credentialFields ?? [];
  const defaults: Record<string, string> = {};
  for (const field of fields) {
    if (field.persistInMetadata === true && field.defaultValue !== undefined) {
      defaults[`credential_${field.key}`] = field.defaultValue;
    }
  }
  return defaults;
};

const slackSetupMetadata = (type: string, setup?: SlackSetupMetadata): Record<string, string> => {
  if (type !== "slack" || !setup) return {};
  if (
    setup.setup_method !== "oauth" &&
    setup.setup_method !== "manifest" &&
    setup.setup_method !== "webhook"
  )
    return {};

  const metadata: Record<string, string> = { setup_method: setup.setup_method };
  if (setup.setup_method === "oauth") {
    const teamId = setup.slack_team_id?.trim();
    const teamName = setup.slack_team_name?.trim();
    const channelId = setup.slack_channel_id?.trim();
    if (teamId) metadata.slack_team_id = teamId;
    if (teamName) metadata.slack_team_name = teamName;
    if (channelId) metadata.slack_channel_id = channelId;
  } else if (setup.setup_method === "manifest") {
    const appName = setup.slack_app_name?.trim();
    if (appName) metadata.slack_app_name = appName;
  }
  return metadata;
};

const buildDestinationMetadata = (
  type: string,
  credentials: Record<string, unknown>,
  setup?: SlackSetupMetadata,
): Record<string, string> => ({
  prebuilt_type: type,
  // A field left empty sends its default, so a live send renders what Test showed.
  ...persistedCredentialDefaults(type),
  ...persistedCredentialMetadata(type, credentials),
  ...generatePrebuiltMetadata(type, credentials),
  ...slackSetupMetadata(type, setup),
});

// Keep in sync with buildDestinationMetadata: form-owned keys must drop stale saved values.
const PREBUILT_FORM_METADATA = /^(prebuilt_type|setup_method|credential_.*|slack_.*|jira_.*)$/;
// Generic PagerDuty keys are only form-owned for PagerDuty destinations.
const PAGERDUTY_FORM_METADATA = /^(routing_key|severity|source)$/;

const savedMetadataValues = (saved: DestinationPayload["metadata"]): Record<string, string> => {
  let parsed: unknown = saved;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed || "{}");
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") metadata[key] = value;
  }
  return metadata;
};

const mergeDestinationMetadata = (
  type: string,
  saved: DestinationPayload["metadata"],
  formMetadata: Record<string, string>,
): Record<string, string> => {
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(savedMetadataValues(saved))) {
    const owned =
      PREBUILT_FORM_METADATA.test(key) ||
      (type === "pagerduty" && PAGERDUTY_FORM_METADATA.test(key));
    if (!owned) metadata[key] = value;
  }
  return { ...metadata, ...formMetadata };
};

export const requestErrorMessage = (error: unknown, fallback: I18nText): I18nText => {
  if (!error || typeof error !== "object") return fallback;
  const requestError = error as {
    message?: unknown;
    response?: { data?: { error?: unknown; message?: unknown } };
  };
  const candidate =
    requestError.response?.data?.error ??
    requestError.response?.data?.message ??
    requestError.message;
  return typeof candidate === "string" && candidate ? raw(candidate) : fallback;
};

/**
 * Parses a comma/space-separated string of email recipients into an array.
 */
function parseEmailRecipients(recipients: string | string[]): string[] {
  if (Array.isArray(recipients)) return recipients;
  return (recipients || "")
    .split(/[,\s]+/)
    .map((e: string) => e.trim())
    .filter(Boolean);
}

/**
 * Composable for managing prebuilt alert destinations
 * Provides functionality for template management, validation, testing, and creation
 */
export function usePrebuiltDestinations() {
  const { t } = useI18nTyped();
  const store = useStore();

  // Reactive state
  const isLoading = ref(false);
  const isTestInProgress = ref(false);
  const lastTestResult = ref<TestResult | null>(null);
  let testRequestVersion = 0;

  const clearTestResult = (): void => {
    testRequestVersion += 1;
    lastTestResult.value = null;
    isTestInProgress.value = false;
  };

  const publishTestResult = (version: number, result: TestResult): TestResult => {
    if (version === testRequestVersion) lastTestResult.value = result;
    return result;
  };

  // Computed properties
  const organizationIdentifier = computed(() => store.state.selectedOrganization.identifier);

  const createDestinationWrite = useMutation(() =>
    saveDestinationMutation(organizationIdentifier.value, () => false),
  );
  const updateDestinationWrite = useMutation(() =>
    saveDestinationMutation(organizationIdentifier.value, () => true),
  );

  /**
   * Get all available prebuilt destination types
   */
  const availableTypes = computed(() => PREBUILT_DESTINATION_TYPES);

  /**
   * Get popular prebuilt destination types for prioritized display
   */
  const popularTypes = computed(() => getPopularPrebuiltTypes());

  /**
   * Get prebuilt destination types grouped by category
   */
  const typesByCategory = computed(() => getPrebuiltTypesByCategory());

  /**
   * Fetch system templates from backend and cache them
   */
  async function fetchSystemTemplates(): Promise<void> {
    try {
      // Check if already cached
      if (systemTemplatesCache.value.size > 0) {
        return;
      }

      // Fetch system templates from backend
      const response = await templatesService.get_system_templates({
        org_identifier: organizationIdentifier.value,
      });

      // Handle response and cache templates
      let templates: any[] = [];
      if (Array.isArray(response.data)) {
        templates = response.data;
      } else if (response.data?.list && Array.isArray(response.data.list)) {
        templates = response.data.list;
      }

      // Cache templates by name for quick lookup
      systemTemplatesCache.value.clear();
      templates.forEach((template: any) => {
        systemTemplatesCache.value.set(template.name, template);
      });
    } catch (error) {
      console.error("Failed to fetch system templates from backend:", error);
      // Don't throw - allow destination operations to proceed
      // Backend will handle template resolution
    }
  }

  /**
   * Get a cached system template by type
   */
  function getSystemTemplate(type: string): Record<string, any> | null {
    const templateName = `prebuilt_${type}`;
    return systemTemplatesCache.value.get(templateName) || null;
  }

  /**
   * Validate credentials for a specific prebuilt destination type
   */
  function validateCredentials(type: string, credentials: Record<string, any>): ValidationResult {
    const config = getPrebuiltConfig(type);
    if (!config) {
      return {
        isValid: false,
        errors: { type: t("alerts.prebuilt.unknownDestinationType") },
      };
    }

    const errors: Record<string, string> = {};
    const servicenow = type === "servicenow" ? enterpriseSignIn(credentials) : null;

    // Validate each credential field
    for (const field of config.credentialFields) {
      const value = credentials[field.key];

      if (type === "jira" && field.key === "token" && jiraKeepsSavedToken(credentials)) continue;
      if (servicenow && !servicenowUsesField(servicenow, field.key)) continue;

      // Check required fields
      if (field.required && (!value || value.toString().trim() === "")) {
        errors[field.key] = t("alerts.validation.credentialFieldRequired", {
          field: t(field.labelKey),
        });
        continue;
      }

      // Skip validation if field is optional and empty
      if (!field.required && (!value || value.toString().trim() === "")) {
        continue;
      }

      // Apply custom validator if present. Configs are Vue-less and carry i18n
      // keys, so resolve the returned `{ key, params }` here (see CredentialField).
      if (field.validator && value) {
        const validationResult = field.validator(value.toString());
        if (validationResult !== true) {
          errors[field.key] = t(validationResult.key, validationResult.params ?? {});
        }
      }
    }

    for (const issue of servicenow ? servicenowSignInIssues(servicenow, credentials) : []) {
      errors[issue.field] ??= t(issue.messageKey, issue.params ?? {});
    }

    return {
      isValid: Object.keys(errors).length === 0,
      errors,
    };
  }

  /**
   * Generate preview data for template preview
   */
  async function generatePreview(type: string, credentials?: Record<string, any>): Promise<string> {
    const templateBody = await prebuiltTemplateBody(type);
    return templateBody === null ? "" : fillSampleData(templateBody, credentials, type);
  }

  /** The prebuilt type's template body as stored, placeholders unfilled; null for an unknown type. */
  async function prebuiltTemplateBody(type: string): Promise<string | null> {
    const config = getPrebuiltConfig(type);
    if (!config) return null;

    // Ensure system templates are fetched
    await fetchSystemTemplates();

    // Get template from cache or fetch from backend
    let templateBody = config.templateBody; // Fallback
    const cachedTemplate = getSystemTemplate(type);

    if (cachedTemplate?.body) {
      templateBody = cachedTemplate.body;
    } else {
      // Try fetching directly if not in cache
      try {
        const templateResponse = await templatesService.get_by_name({
          org_identifier: organizationIdentifier.value,
          template_name: config.templateName,
        });
        if (templateResponse.data?.body) {
          templateBody = templateResponse.data.body;
        }
      } catch (error) {
        console.warn("Failed to fetch template from backend, using fallback:", error);
        // Continue with hardcoded template as fallback
      }
    }

    return templateBody;
  }

  /**
   * Replace `{placeholder}` tokens in a template body with sample alert data,
   * overridden by the given credentials. Unknown tokens are left as written,
   * and so is `{rows}`, which is never faked (see useTemplatePreview). Every
   * built-in sample value is JSON-string-safe (no quote, backslash or newline),
   * so a JSON template stays valid JSON once filled; credential overrides are
   * user text and are inserted as given.
   */
  function fillSampleData(
    templateBody: string,
    credentials?: Record<string, unknown>,
    type?: string,
  ): string {
    // Generate realistic alert URL using current browser context
    const baseUrl = window.location.origin;
    const orgId = organizationIdentifier.value;
    const now = Date.now() * 1000; // microseconds
    const oneHourAgo = now - 60 * 60 * 1000 * 1000;

    // Sample alert data with realistic context
    const sampleData: Record<string, string> = {
      alert_name: "Test Alert - High CPU Usage",
      alert_status: "firing",
      stream_name: "system-metrics",
      stream_type: "logs",
      alert_count: "15",
      alert_operator: "greater than",
      alert_threshold: "80", // a bare number, as the server sends it
      alert_time: new Date().toLocaleString(),
      alert_trigger_time_str: new Date().toLocaleString(),
      // Use actual OpenObserve instance URL instead of fake example
      alert_url: `${baseUrl}/web/logs?org_identifier=${orgId}&stream_type=logs&stream=system-metrics&from=${oneHourAgo}&to=${now}&type=alert_destination_test`,
      // Default values for credential-based fields
      integration_key: "sample-integration-key",
      routing_key: "sample-integration-key",
      source: "openobserve",
      severity: "error",
      assignment_group: "IT Operations",
      api_key: "sample-api-key",
      // The rest of the template variable guide. The numeric values are bare
      // digits, so a template may use them unquoted as JSON numbers.
      org_name: orgId,
      alert_type: "scheduled",
      episode_id: "sample-episode-id",
      alert_period: "10",
      alert_agg_value: "92.5",
      alert_description: "Sample alert sent to test this destination",
      // The server's %Y-%m-%dT%H:%M:%S format
      alert_start_time: new Date(oneHourAgo / 1000).toISOString().slice(0, 19),
      alert_end_time: new Date(now / 1000).toISOString().slice(0, 19),
      alert_trigger_time: String(now),
      alert_trigger_time_millis: String(now / 1000),
      alert_trigger_time_seconds: String(Math.floor(now / 1000 / 1000)),
      // Slack's named red, so a test send shows a firing bar without a UI hex literal.
      status_color: "danger",
    };

    // Override with actual credentials if provided
    if (credentials) {
      // Map credential keys to template placeholder names
      if (credentials.integrationKey) {
        sampleData.integration_key = String(credentials.integrationKey);
        sampleData.routing_key = String(credentials.integrationKey);
      }
      if (credentials.severity) {
        sampleData.severity = String(credentials.severity);
      }
      if (credentials.apiKey) {
        sampleData.api_key = String(credentials.apiKey);
      }
      if (credentials.assignmentGroup) {
        sampleData.assignment_group = String(credentials.assignmentGroup);
      }
    }

    // Config defaults fill first, then the value persisted for this destination overrides.
    if (type) {
      Object.assign(
        sampleData,
        persistedCredentialDefaults(type),
        persistedCredentialMetadata(type, credentials ?? {}),
      );
    }

    // Replace placeholders in the template with sample data
    let filled = templateBody;
    for (const [key, value] of Object.entries(sampleData)) {
      const regex = new RegExp(`{${key}}`, "g");
      filled = filled.replace(regex, () => value);
    }

    return filled;
  }

  /** A refused secret ref names its reason; any other failure shows the server's own text. */
  const testFailureText = (error: unknown): I18nText =>
    refErrorText(
      t,
      (error as { response?: { data?: { secret_error?: string } } })?.response?.data?.secret_error,
    ) ?? requestErrorMessage(error, t("alerts.prebuilt.testFailedUnknownError"));

  /** `name` is the saved destination whose refs are checked; only ServiceNow sends `customHeaders`. */
  async function testDestination(
    type: string,
    credentials: Record<string, any>,
    template?: string,
    name?: string,
    customHeaders: Record<string, string> = {},
  ): Promise<TestResult> {
    const requestVersion = ++testRequestVersion;
    try {
      isTestInProgress.value = true;

      // Validate credentials first
      const validation = validateCredentials(type, credentials);
      if (!validation.isValid) {
        const firstError = Object.values(validation.errors)[0];
        const result = {
          success: false,
          error: t("alerts.prebuilt.validationError", { error: firstError }),
          timestamp: Date.now(),
        };
        return publishTestResult(requestVersion, result);
      }

      // The Basic header is base64-encoded here, so a ref in it would go out as text.
      if (
        type === "servicenow" &&
        enterpriseSignIn(credentials) === "typed" &&
        [credentials.username, credentials.password].some(holdsRef)
      ) {
        return publishTestResult(requestVersion, {
          success: false,
          error: refusedFieldText(t),
          timestamp: Date.now(),
        });
      }

      const config = getPrebuiltConfig(type);
      if (!config) {
        const result = {
          success: false,
          error: t("alerts.prebuilt.invalidDestinationType"),
          timestamp: Date.now(),
        };
        return publishTestResult(requestVersion, result);
      }

      // Jira's test creates a real issue through the server, with the server's error text on failure.
      if (type === "jira") {
        try {
          const response = await alertDestinationService.jiraSetup<JiraTestIssueResponse>(
            organizationIdentifier.value,
            jiraSetupRequest(credentials, "test_issue"),
            name,
          );
          return publishTestResult(requestVersion, {
            success: true,
            timestamp: Date.now(),
            issue: response.data,
          });
        } catch (error: unknown) {
          return publishTestResult(requestVersion, {
            success: false,
            timestamp: Date.now(),
            error: requestErrorMessage(error, t("alerts.prebuilt.testFailedUnknownError")),
          });
        }
      }

      const testUrl = generateDestinationUrl(type, credentials);
      const testHeaders = generateDestinationHeaders(type, credentials);

      // For email type, send email-specific test request to backend
      if (type === "email") {
        const testBody = template
          ? await renderTemplateBody(template, { type, credentials })
          : await generatePreview(type, credentials);
        const emailRecipients = parseEmailRecipients(credentials.recipients);

        const testResult = await alertDestinationService.test({
          org_identifier: organizationIdentifier.value,
          destination_name: name,
          data: {
            type: "email",
            recipients: emailRecipients,
            body: testBody,
          },
        });

        const result: TestResult = {
          success: testResult.data.success || false,
          timestamp: Date.now(),
          error: testResult.data.error,
          genericSample: !template,
        };
        return publishTestResult(requestVersion, result);
      }

      // The server fills the template from the metadata, so a ref in a credential is resolved, never sent as text.
      const testBody = template
        ? await renderTemplateBody(template, { type, credentials }, true)
        : ((await prebuiltTemplateBody(type)) ?? "");
      const unsigned = {
        headers: testHeaders,
        metadata: buildDestinationMetadata(type, credentials),
      };
      const signed =
        type === "servicenow"
          ? signServiceNow(credentials, {
              ...unsigned,
              headers: { ...testHeaders, ...customHeaders },
            })
          : unsigned;
      const testResult = await alertDestinationService.test({
        org_identifier: organizationIdentifier.value,
        destination_name: name,
        data: {
          url: testUrl,
          method: config.method,
          headers: signed.headers,
          body: testBody,
          metadata: signed.metadata,
          ...(name ? { name } : {}),
        },
      });

      const result: TestResult = {
        success: testResult.data.success || false,
        timestamp: Date.now(),
        error: testResult.data.error,
        statusCode: testResult.data.statusCode,
        genericSample: !template,
      };
      if (
        type === "servicenow" &&
        servicenowExplains(enterpriseSignIn(credentials), result.statusCode)
      ) {
        result.explained = true;
      }
      return publishTestResult(requestVersion, result);
    } catch (error: unknown) {
      const result: TestResult = {
        success: false,
        error: testFailureText(error),
        timestamp: Date.now(),
      };

      return publishTestResult(requestVersion, result);
    } finally {
      if (requestVersion === testRequestVersion) isTestInProgress.value = false;
    }
  }

  /** Render a template, fetched by name so a recent edit is used, as its destination sends it.
   * A raw body gets sample values, or stays unfilled for the server to fill when `unfilled`. */
  async function renderTemplateBody(
    name: string,
    prebuilt?: { type: string; credentials: Record<string, any> },
    unfilled = false,
  ): Promise<string> {
    const response = await templatesService.get_by_name({
      org_identifier: organizationIdentifier.value,
      template_name: name,
    });
    const template: Template = response.data;
    if (template.kind === "content") {
      const channel = prebuilt
        ? templateChannelFor(
            prebuilt.type,
            generateDestinationUrl(prebuilt.type, prebuilt.credentials),
          )
        : "webhook";
      const preview = await templatesService.preview({
        org_identifier: organizationIdentifier.value,
        data: { definition: JSON.parse(template.body), channel },
      });
      const payload = preview.data.payload;
      if (channel === "email") return payload.html;
      // The server renderer leaves the integration key to the destination.
      if (channel === "pagerduty")
        payload.routing_key = unfilled ? "{routing_key}" : prebuilt?.credentials.integrationKey;
      return JSON.stringify(payload, null, 2);
    }
    const body = String(template.body ?? "");
    return unfilled ? body : fillSampleData(body, prebuilt?.credentials, prebuilt?.type);
  }

  /**
   * Test a custom Web Hook destination by sending its selected template,
   * filled with sample data, to the URL the user entered
   */
  async function testCustomDestination(input: {
    url: string;
    method: string;
    headers: Record<string, string>;
    skipTlsVerify: boolean;
    template?: string;
    /** The saved destination under edit, so its refs are checked as that destination's. */
    name?: string;
  }): Promise<TestResult> {
    const requestVersion = ++testRequestVersion;
    const missingField = (field: I18nText): TestResult =>
      publishTestResult(requestVersion, {
        success: false,
        error: t("alerts.prebuilt.validationError", {
          error: t("alerts.validation.credentialFieldRequired", { field }),
        }),
        timestamp: Date.now(),
      });
    try {
      isTestInProgress.value = true;

      if (!input.url.trim()) return missingField(t("alert_destinations.url"));
      if (!input.template) return missingField(t("alert_destinations.template"));

      const body = await renderTemplateBody(input.template);

      // A real alert send adds a JSON content type when the destination has none.
      const headers = { ...input.headers };
      if (!Object.keys(headers).some((key) => /^content-type$/i.test(key))) {
        headers["Content-Type"] = "application/json";
      }

      const testResult = await alertDestinationService.test({
        org_identifier: organizationIdentifier.value,
        destination_name: input.name,
        data: {
          url: input.url.trim(),
          method: input.method,
          headers,
          body,
          skipTlsVerify: input.skipTlsVerify,
          ...(input.name ? { name: input.name } : {}),
        },
      });

      const result: TestResult = {
        success: testResult.data.success || false,
        timestamp: Date.now(),
        error: testResult.data.error,
        statusCode: testResult.data.statusCode,
      };
      return publishTestResult(requestVersion, result);
    } catch (error: unknown) {
      const result: TestResult = {
        success: false,
        error: testFailureText(error),
        timestamp: Date.now(),
      };

      return publishTestResult(requestVersion, result);
    } finally {
      if (requestVersion === testRequestVersion) isTestInProgress.value = false;
    }
  }

  function reportSaveError(error: any, silentStatuses: number[] = [403]) {
    const refRefusal = refErrorText(t, error?.response?.data?.secret_error);
    if (
      !refRefusal &&
      (silentStatuses.includes(error?.response?.status) || isAuthzOutageError(error))
    )
      return;
    toast({
      variant: "error",
      message:
        refRefusal ?? requestErrorMessage(error, t("alerts.prebuilt.testFailedUnknownError")),
    });
  }

  /**
   * Create a prebuilt destination with auto-linked template
   *
   * `templateOverride` lets callers attach a user-chosen custom template
   * instead of the standard `prebuilt_<type>` one — required to let multiple
   * destinations of the same prebuilt type use different message bodies.
   */
  async function createDestination(
    type: string,
    name: string,
    credentials: Record<string, any>,
    headers: Record<string, string> = {},
    skipTlsVerify: boolean = false,
    templateOverride?: string,
    setup?: SlackSetupMetadata,
  ): Promise<void> {
    try {
      isLoading.value = true;

      // Ensure system templates exist
      await fetchSystemTemplates();

      // Validate inputs
      const validation = validateCredentials(type, credentials);
      if (!validation.isValid) {
        throw new Error(
          t("alerts.prebuilt.validationError", {
            error: Object.values(validation.errors).join(", "),
          }),
        );
      }

      const config = getPrebuiltConfig(type);
      if (!config) {
        throw new Error(t("alerts.prebuilt.invalidDestinationType"));
      }

      // Generate destination data
      const destinationUrl = generateDestinationUrl(type, credentials);
      const destinationHeaders = generateDestinationHeaders(type, credentials);
      const templateName = templateOverride?.trim() || config.templateName;

      // Create destination payload
      // Email destinations use different payload structure than HTTP destinations
      let destinationData: any;

      if (type === "email") {
        // Email destination - no URL or HTTP-specific fields
        destinationData = {
          name,
          type: "email",
          template: templateName,
          skip_tls_verify: skipTlsVerify,
          output_format: "json",
          destination_type_name: type,
          emails: parseEmailRecipients(credentials.recipients),
          metadata: buildDestinationMetadata(type, credentials, setup),
        };
      } else {
        // HTTP-based destinations (Slack, Teams, PagerDuty, Opsgenie, ServiceNow, Discord)
        destinationData = {
          name,
          type: "http",
          url: destinationUrl,
          method: config.method,
          template: templateName,
          skip_tls_verify: skipTlsVerify,
          headers: { ...destinationHeaders, ...headers },
          output_format: "json",
          destination_type_name: type,
          metadata: buildDestinationMetadata(type, credentials, setup),
        };

        if (type === "servicenow") {
          Object.assign(destinationData, signServiceNow(credentials, destinationData));
        }
      }

      // Create the destination
      await createDestinationWrite.mutateAsync({ destination_name: name, data: destinationData });

      toast({
        variant: "success",
        message: t("alert_destinations.saved"),
      });
    } catch (error) {
      reportSaveError(error);
      throw error;
    } finally {
      isLoading.value = false;
    }
  }

  /**
   * Update an existing prebuilt destination
   *
   * `templateOverride` mirrors the create path: when non-empty it replaces
   * the standard `prebuilt_<type>` template so a user can swap a prebuilt
   * destination over to a custom message body without dropping the prebuilt
   * destination type.
   */
  async function updateDestination(
    type: string,
    originalName: string,
    name: string,
    credentials: Record<string, any>,
    headers: Record<string, string> = {},
    skipTlsVerify: boolean = false,
    templateOverride?: string,
    setup?: SlackSetupMetadata,
    revision?: string,
    savedMetadata?: DestinationPayload["metadata"],
  ): Promise<void> {
    try {
      isLoading.value = true;

      // Ensure system templates exist
      await fetchSystemTemplates();

      // Skip credential validation in update mode - credentials are optional
      // User might not be changing credentials, and sensitive fields are cleared for security

      const config = getPrebuiltConfig(type);
      if (!config) {
        throw new Error(t("alerts.prebuilt.invalidDestinationType"));
      }

      // Generate destination data
      const destinationUrl = generateDestinationUrl(type, credentials);
      const destinationHeaders = generateDestinationHeaders(type, credentials);
      const templateName = templateOverride?.trim() || config.templateName;

      // PUT replaces metadata; keep saved keys this form does not own.
      const metadata = mergeDestinationMetadata(
        type,
        savedMetadata,
        buildDestinationMetadata(type, credentials, setup),
      );
      let destinationData: any;

      if (type === "email") {
        destinationData = {
          name,
          type: "email",
          template: templateName,
          skip_tls_verify: skipTlsVerify,
          output_format: "json",
          destination_type_name: type,
          emails: parseEmailRecipients(credentials.recipients),
          metadata,
        };
      } else {
        destinationData = {
          name,
          type: "http",
          url: destinationUrl,
          method: config.method,
          template: templateName,
          skip_tls_verify: skipTlsVerify,
          headers: { ...destinationHeaders, ...headers },
          output_format: "json",
          destination_type_name: type,
          metadata,
        };

        if (type === "servicenow") {
          Object.assign(destinationData, signServiceNow(credentials, destinationData));
        }
        // For Opsgenie, drop the Authorization header when apiKey is blank so the
        // existing stored value is preserved. generateDestinationHeaders always
        // produces an Authorization header, but it will contain "GenieKey " when
        // the credential is empty.
        if (type === "opsgenie" && !credentials.apiKey) {
          delete destinationData.headers["Authorization"];
        }
      }

      // Update the destination
      // Original name for lookup: a rename must still address the old row.
      await updateDestinationWrite.mutateAsync({
        destination_name: originalName,
        data: destinationData,
        revision,
      });

      toast({
        variant: "success",
        message: t("alert_destinations.saved"),
      });
    } catch (error) {
      // A stale form is reloaded by the form itself, which says why.
      reportSaveError(error, [403, 412]);
      throw error;
    } finally {
      isLoading.value = false;
    }
  }

  /**
   * Convert an existing custom destination to prebuilt
   */
  async function convertToPrebuilt(
    destinationName: string,
    targetType: PrebuiltTypeId,
  ): Promise<void> {
    try {
      isLoading.value = true;

      // Get existing destination
      const existing = (await alertDestinationService.get_by_name({
        org_identifier: organizationIdentifier.value,
        destination_name: destinationName,
      })) as unknown as Destination;

      const config = getPrebuiltConfig(targetType);
      if (!config) {
        throw new Error(t("alerts.prebuilt.invalidTargetType"));
      }

      // Ensure system templates exist
      await fetchSystemTemplates();

      // Update destination with prebuilt configuration
      const updatedData = {
        ...existing,
        template: config.templateName,
        headers: {
          ...existing.headers,
          ...config.headers,
        },
        metadata: {
          ...existing.metadata,
          prebuilt_type: targetType,
          converted_from_custom: true,
          conversion_date: new Date().toISOString(),
        },
      };

      await updateDestinationWrite.mutateAsync({
        destination_name: destinationName,
        data: updatedData,
      });

      toast({
        variant: "success",
        message: t("alerts.prebuilt.conversionSuccess"),
      });
    } catch (error) {
      reportSaveError(error);
      throw error;
    } finally {
      isLoading.value = false;
    }
  }

  // Watch for organization changes and clear cache
  watch(organizationIdentifier, () => {
    systemTemplatesCache.value.clear();
  });

  // Return composable interface
  return {
    // State
    isLoading,
    isTestInProgress,
    lastTestResult,
    clearTestResult,

    // Computed
    availableTypes,
    popularTypes,
    typesByCategory,

    // Methods
    fetchSystemTemplates,
    validateCredentials,
    generatePreview,
    testDestination,
    renderTemplateBody,
    testCustomDestination,
    createDestination,
    updateDestination,
    detectPrebuiltType,
    convertToPrebuilt,

    // Utility functions
    getPrebuiltConfig,
    isPrebuiltType,
    generateDestinationUrl,
    generateDestinationHeaders,
  };
}
