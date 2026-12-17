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

import { getImageURL } from "@/utils/queryUtils";

// The server's preset has no logo field, so known ones are mapped by id.
const PRESET_LOGOS: Record<string, string> = {
  datadog: "datadog",
  dynatrace: "dynatrace",
  grafana: "grafana",
  github: "github",
  gitlab: "gitlab",
  linear: "linear",
  jira: "jira",
  confluence: "confluence",
  argocd: "argocd",
  slack: "slack",
  pagerduty: "pagerduty",
  servicenow: "servicenow",
  kubernetes: "kubernetes",
};

const PRESET_LOGOS_INVERT_IN_DARK = new Set(["github"]);

/** A preset's logo, or `undefined` when none ships for it. */
export function presetLogoOf(id: string): { image: string; invertInDark: boolean } | undefined {
  const logo = PRESET_LOGOS[id];
  if (!logo) return undefined;
  return {
    image: getImageURL(`images/ai_toolsets/${logo}.svg`),
    invertInDark: PRESET_LOGOS_INVERT_IN_DARK.has(id),
  };
}
