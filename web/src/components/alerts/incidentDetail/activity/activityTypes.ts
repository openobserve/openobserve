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

import type { IconName } from "@/lib/core/Icon/OIcon.types";
import type { I18nKey, I18nText } from "@/types/i18n";

export const ACTIVITY_CATEGORIES = ["paging", "status", "notes", "ai", "firings"] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

export type ActivityTone = "neutral" | "critical" | "warning" | "info" | "ok" | "ai" | "accent";

/** A word of a sentence that isn't plain text: an alert's name in mono, a link to another incident. */
export interface ActivityPart {
  kind: "text" | "alert" | "incident";
  value: string;
  /** The incident a part of that kind opens. */
  id?: string;
}

/** A translated sentence whose named slots are drawn by kind. */
export interface ActivitySentence {
  key: I18nKey;
  parts: Record<string, ActivityPart>;
  plural?: number;
}

export interface ActivityStep {
  at: number;
  text: I18nText;
  who?: string;
  detail?: string;
}

/** One line of the Activity tab, whatever it came from. */
export interface ActivityEntry {
  id: string;
  /** Microseconds. */
  at: number;
  category: ActivityCategory;
  /** `card` stands out, `line` is routine, `firing` folds with its neighbours. */
  look: "card" | "line" | "firing";
  tone: ActivityTone;
  icon: IconName;
  title: I18nText;
  sentence?: ActivitySentence;
  text?: I18nText;
  /** What a person wrote; keeps its line breaks. */
  message?: string;
  details?: I18nText[];
  labels?: [key: string, value: string][];
  /** The steps of an analysis run, shown on demand. */
  steps?: ActivityStep[];
  /** Who did it; absent for the system. */
  actor?: string;
}
