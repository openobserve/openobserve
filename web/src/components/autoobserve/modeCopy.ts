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

import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";
import type { AutoObserveMode, AutoObserveModeView } from "@/services/autoobserve";

export const MODE_COPY: Record<AutoObserveMode, { label: I18nKey; sentence: I18nKey }> = {
  advise: {
    label: "settings.autoobserveMode.modes.advise.label",
    sentence: "settings.autoobserveMode.modes.advise.sentence",
  },
  ask: {
    label: "settings.autoobserveMode.modes.ask.label",
    sentence: "settings.autoobserveMode.modes.ask.sentence",
  },
  auto: {
    label: "settings.autoobserveMode.modes.auto.label",
    sentence: "settings.autoobserveMode.modes.auto.sentence",
  },
  full: {
    label: "settings.autoobserveMode.modes.full.label",
    sentence: "settings.autoobserveMode.modes.full.sentence",
  },
};

/** The org's mode in the one sentence every surface uses; null on a server without modes. */
export const modeSentence = (
  t: TranslateFn,
  view: AutoObserveModeView | null | undefined,
): I18nText | null => {
  const copy = view ? MODE_COPY[view.effective_mode] : undefined;
  return copy ? t(copy.sentence) : null;
};
