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

import type {
  AutoResolveEntityRef,
  AutoResolveIncidentRelated,
  AutoResolveSaved,
} from "@/services/autoresolve";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { entityNoun, sharedKind } from "@/utils/autoresolve/responseText";

/** One detection of a case, as the case's Response tab is given it. */
export interface CaseAutoResolveDetection {
  id: string;
  name: string;
  /** The server says the detection was deleted. */
  gone?: boolean;
  /** The person cannot read the detection. */
  unavailable?: boolean;
  /** A real-time or composite detection, which cannot start an AutoResolve. */
  unsupported?: boolean;
}

/** A detection the composer offers for new cases, with why it cannot be checked. */
export interface CaseComposerDetection {
  id: string;
  name: string;
  reason: I18nText | null;
}

/** A detection of the case and the saved AutoResolve it starts on new cases. */
export interface CaseDetectionRunner {
  detection: CaseAutoResolveDetection;
  saved: AutoResolveIncidentRelated;
}

/** The server takes at most this many links on one new AutoResolve. */
export const MAX_NEW_LINKS = 10;

/** Each readable detection's AutoResolve, paused ones too: a detection keeps one, so Set up leaves.
 *  `related` names one link per AutoResolve, so its full view, once read, gives every link. */
export const caseDetectionRunners = (
  detections: readonly CaseAutoResolveDetection[],
  related: readonly AutoResolveIncidentRelated[],
  views: ReadonlyMap<string, Pick<AutoResolveSaved, "triggers">>,
): CaseDetectionRunner[] =>
  detections.flatMap((detection) => {
    if (detection.gone || detection.unavailable || !detection.id) return [];
    const starts = (r: AutoResolveIncidentRelated) => {
      const links = views.get(r.id)?.triggers ?? [r];
      return links.some(
        (l) => ("kind" in l ? l.kind : l.trigger_kind) === "alert" && l.alert_id === detection.id,
      );
    };
    const saved = related.find(starts);
    return saved ? [{ detection, saved }] : [];
  });

/** Why no AutoResolve can be attached to the detection at all; null when one can. */
export const detectionRefusal = (d: CaseAutoResolveDetection, t: TranslateFn): I18nText | null => {
  if (d.gone) return t("autoresolve.response.case.detectionGone");
  if (d.unavailable || !d.id) return t("autoresolve.response.case.detectionHidden");
  if (d.unsupported) return t("autoresolve.response.case.detectionUnsupported");
  return null;
};

/** "This case now (203.0.113.7 and 2 more)", or without brackets when the case names no entity. */
export const thisCaseLabel = (
  entities: readonly AutoResolveEntityRef[],
  t: TranslateFn,
): I18nText => {
  if (!entities.length) return t("autoresolve.response.case.composer.thisCase");
  const shown =
    entities.length === 1
      ? raw(entities[0].value)
      : t("autoresolve.response.case.composer.entitiesMore", {
          first: raw(entities[0].value),
          n: entities.length - 1,
        });
  return t("autoresolve.response.case.composer.thisCaseOf", { entities: shown });
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A goal for every case the detection opens: this case's own values read as "this case's IP". */
export function caseGeneralGoal(
  goal: string,
  entities: readonly AutoResolveEntityRef[],
  t: TranslateFn,
): string {
  const longestFirst = [...entities].sort((a, b) => b.value.length - a.value.length);
  return longestFirst.reduce((text, e) => {
    if (!e.value) return text;
    // Whole address tokens only (2001:db8::1 in abcd:2001:db8::1 stays); a sentence's end dot or
    // colon is punctuation, not part of the address.
    const at = new RegExp(`(?<![\\w.:-])${escapeRegExp(e.value)}(?![\\w-]|[.:][\\w.:-])`, "g");
    const noun = entityNoun(e.kind, 1, t);
    return text.replace(at, String(t("autoresolve.response.case.composer.entityInGoal", { noun })));
  }, goal);
}

/** The goal a detection suggests when the case has no analysis yet, over the case's entity kind. */
export const detectionGoal = (
  detection: string,
  entities: readonly AutoResolveEntityRef[],
  t: TranslateFn,
): string =>
  String(
    t("autoresolve.response.case.composer.detectionGoal", {
      detection: raw(detection),
      nouns: entityNoun(sharedKind(entities), 2, t),
    }),
  );
