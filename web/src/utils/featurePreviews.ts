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

import type { I18nKey } from "@/types/i18n";

interface FeaturePreviewAsset {
  light: () => Promise<string>;
  /** Omit for one neutral image used in both themes. */
  dark?: () => Promise<string>;
  altKey: I18nKey;
}

// Bundled assets only: self-hosted installs can be air-gapped, so a remote image would fail there.
export const FEATURE_PREVIEWS = {
  regexPatterns: {
    light: () => import("@/assets/enterprise-previews/regex-patterns.webp").then((m) => m.default),
    altKey: "enterpriseFeature.preview.regexPatterns",
  },
  queues: {
    light: () => import("@/assets/enterprise-previews/queues.webp").then((m) => m.default),
    altKey: "enterpriseFeature.preview.queues",
  },
  playground: {
    light: () => import("@/assets/enterprise-previews/playground.webp").then((m) => m.default),
    altKey: "enterpriseFeature.preview.playground",
  },
} as const satisfies Record<string, FeaturePreviewAsset>;

export type FeaturePreviewId = keyof typeof FEATURE_PREVIEWS;

export function featurePreviewAltKey(id: FeaturePreviewId): I18nKey {
  return FEATURE_PREVIEWS[id].altKey;
}

/** Resolves the image URL for the theme; loads the chunk on first call only. */
export function loadFeaturePreview(id: FeaturePreviewId, isDark: boolean): Promise<string> {
  const asset: FeaturePreviewAsset = FEATURE_PREVIEWS[id];
  return (isDark && asset.dark ? asset.dark : asset.light)();
}

export type FeatureLegendTone = "success" | "warning" | "error" | "accent" | "inferred";

interface FeatureIllustrationDefinition {
  /** Right caption of the preview card, in place of the plain "Illustration". */
  hintKey: I18nKey;
  legend: readonly { labelKey: I18nKey; tone: FeatureLegendTone }[];
}

/** The tabs of the incidents illustration. */
export const INCIDENT_ILLUSTRATION_VIEWS = ["overview", "graph", "rca", "activity"] as const;
export type IncidentIllustrationView = (typeof INCIDENT_ILLUSTRATION_VIEWS)[number];

/** Interactive illustrations a feature can opt into; the component is mapped in FeaturePreviewCard. */
export const FEATURE_ILLUSTRATIONS = {
  serviceGraph: {
    hintKey: "enterpriseFeature.lockedPage.illustration.serviceGraph.hint",
    legend: [
      {
        labelKey: "enterpriseFeature.lockedPage.illustration.serviceGraph.status.healthy",
        tone: "success",
      },
      {
        labelKey: "enterpriseFeature.lockedPage.illustration.serviceGraph.status.degraded",
        tone: "warning",
      },
      {
        labelKey: "enterpriseFeature.lockedPage.illustration.serviceGraph.status.failing",
        tone: "error",
      },
      {
        labelKey: "enterpriseFeature.lockedPage.illustration.serviceGraph.legendInferred",
        tone: "inferred",
      },
    ],
  },
  incidents: {
    hintKey: "enterpriseFeature.lockedPage.illustration.incidents.hint",
    legend: [
      {
        labelKey: "enterpriseFeature.lockedPage.illustration.incidents.severity.p1",
        tone: "error",
      },
      {
        labelKey: "enterpriseFeature.lockedPage.illustration.incidents.severity.p2",
        tone: "warning",
      },
      {
        labelKey: "enterpriseFeature.lockedPage.illustration.incidents.severity.p3",
        tone: "accent",
      },
    ],
  },
  oncall: {
    hintKey: "enterpriseFeature.lockedPage.illustration.oncall.hint",
    legend: [],
  },
  workflows: {
    hintKey: "enterpriseFeature.lockedPage.illustration.workflows.hint",
    legend: [],
  },
  rbac: {
    hintKey: "enterpriseFeature.lockedPage.illustration.rbac.hint",
    legend: [],
  },
  logPatterns: {
    hintKey: "enterpriseFeature.lockedPage.illustration.logPatterns.hint",
    legend: [],
  },
  anomalyDetection: {
    hintKey: "enterpriseFeature.lockedPage.illustration.anomalyDetection.hint",
    legend: [],
  },
  correlation: {
    hintKey: "enterpriseFeature.lockedPage.illustration.correlation.hint",
    legend: [],
  },
} as const satisfies Record<string, FeatureIllustrationDefinition>;

export type FeatureIllustrationId = keyof typeof FEATURE_ILLUSTRATIONS;
