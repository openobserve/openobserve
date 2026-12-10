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

import type { Component } from "vue";
import IllustrationSecurity from "./illustrations/IllustrationSecurity.vue";
import IllustrationScale from "./illustrations/IllustrationScale.vue";
import IllustrationAi from "./illustrations/IllustrationAi.vue";
import IllustrationAnalysis from "./illustrations/IllustrationAnalysis.vue";
import IllustrationServiceGraph from "./illustrations/IllustrationServiceGraph.vue";
import IllustrationIncidents from "./illustrations/IllustrationIncidents.vue";
import IllustrationOnCall from "./illustrations/IllustrationOnCall.vue";
import IllustrationWorkflows from "./illustrations/IllustrationWorkflows.vue";
import IllustrationRbac from "./illustrations/IllustrationRbac.vue";
import IllustrationLogPatterns from "./illustrations/IllustrationLogPatterns.vue";
import IllustrationAnomalyDetection from "./illustrations/IllustrationAnomalyDetection.vue";
import IllustrationCorrelation from "./illustrations/IllustrationCorrelation.vue";
import type { FeatureCategory } from "@/utils/enterpriseFeatures";
import type { FeatureIllustrationId } from "@/utils/featurePreviews";

export const CATEGORY_ILLUSTRATIONS: Record<FeatureCategory, Component> = {
  security: IllustrationSecurity,
  scale: IllustrationScale,
  ai: IllustrationAi,
  analysis: IllustrationAnalysis,
};

// Add the component here when a feature gains an entry in FEATURE_ILLUSTRATIONS.
export const FEATURE_ILLUSTRATION_COMPONENTS: Record<FeatureIllustrationId, Component> = {
  serviceGraph: IllustrationServiceGraph,
  incidents: IllustrationIncidents,
  oncall: IllustrationOnCall,
  workflows: IllustrationWorkflows,
  rbac: IllustrationRbac,
  logPatterns: IllustrationLogPatterns,
  anomalyDetection: IllustrationAnomalyDetection,
  correlation: IllustrationCorrelation,
};
