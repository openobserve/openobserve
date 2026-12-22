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

// Keep in sync with buildDestinationMetadata: keys the prebuilt form rebuilds.
export const PREBUILT_FORM_METADATA =
  /^(prebuilt_type|setup_method|routing_key|severity|source|credential_.*|slack_.*|jira_.*)$/;

export const CUSTOM_WEBHOOK_FORM_METADATA = /^payload_format$/;

// Keep in sync with the metadata.* inputs in CreateDestinationForm.vue.
export const PIPELINE_FORM_METADATA: Partial<Record<string, RegExp>> = {
  splunk: /^(source|sourcetype|hostname)$/,
  datadog: /^(ddsource|ddtags|hostname|service)$/,
};

export function pipelineFormMetadata(type: string): RegExp | undefined {
  return Object.hasOwn(PIPELINE_FORM_METADATA, type) ? PIPELINE_FORM_METADATA[type] : undefined;
}

function parseMetadata(
  saved: string | Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (typeof saved === "string") {
    try {
      const parsed = JSON.parse(saved || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
    return {};
  }
  return saved && typeof saved === "object" && !Array.isArray(saved)
    ? (saved as Record<string, unknown>)
    : {};
}

function isOwned(owned: RegExp | undefined, key: string): boolean {
  if (!owned) return false;
  owned.lastIndex = 0;
  return owned.test(key);
}

export function keptMetadata(
  saved: string | Record<string, unknown> | null | undefined,
  owned?: RegExp,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(parseMetadata(saved))) {
    // Blank values are redacted secrets on read; owned keys are rebuilt from the form.
    if (isOwned(owned, key)) continue;
    if (typeof value !== "string" || value.trim() === "") continue;
    kept[key] = value;
  }
  return kept;
}

export function pickOwnedMetadata(
  saved: string | Record<string, unknown> | null | undefined,
  owned?: RegExp,
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const [key, value] of Object.entries(parseMetadata(saved))) {
    if (isOwned(owned, key) && typeof value === "string") picked[key] = value;
  }
  return picked;
}

export function mergeDestinationMetadata(
  saved: string | Record<string, unknown> | null | undefined,
  owned?: RegExp,
  formMetadata: Record<string, string> = {},
): Record<string, string> {
  return { ...keptMetadata(saved, owned), ...formMetadata };
}
