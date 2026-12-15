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

import { raw, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import type { CardSubstitutions, RichCardContent } from "../types";
import { cicdPodAnnotationStep } from "./cicdShared";

export default function tektonCard(_subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const annotate = cicdPodAnnotationStep(t, {
    namespace: "tekton-pipelines",
    workloads: [{ kind: "deployment", name: "tekton-pipelines-controller", port: 9090 }],
  });
  return {
    provider: {
      id: "tekton",
      name: raw("Tekton"),
      tagline: t("cicdSources.tekton.tagline"),
      logo: getImageURL("images/ingestion/tekton.svg"),
      tone: "#FD495C",
      metaBadges: [t("common.metrics")],
    },
    steps: [
      annotate,
      {
        id: "verify",
        titleKey: "cicdSources.tekton.verifyTitle",
        descriptionKey: "cicdSources.tekton.verifyDesc",
        note: t("cicdSources.tekton.verifyNote"),
        completeOn: "detect",
        detectionAnchor: true,
      },
    ],
    detect: {
      streamType: "metrics",
      match: "keyword",
      streamName: "tekton_pipelines_controller_",
      filter: "",
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/tekton/",
  };
}
