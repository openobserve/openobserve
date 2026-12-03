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

import type { useI18nTyped } from "@/types/i18n";
import {
  asNotificationKind,
  kindLabelKey,
  type NotificationKind,
  type VariableGroup,
} from "@/utils/alerts/notificationKinds";

type Translate = ReturnType<typeof useI18nTyped>["t"];

/** The chips under the body; every kind fills them. */
export const COMMON_CHIPS = [
  "alert_name",
  "alert_status",
  "alert_description",
  "notification_event_label",
  "alert_level_label",
  "stream_name",
  "alert_url",
  "alert_trigger_time_utc",
] as const;

export interface VariableOption {
  group: string;
  name: string;
}

/** Every variable of `groups` in group order whose name contains `query`; `group.<label>` is a pattern. */
export function variableOptions(groups: VariableGroup[], query = ""): VariableOption[] {
  const needle = query.trim().replace(/^\{/, "").replace(/\}$/, "").toLowerCase();
  return groups.flatMap((g) =>
    g.variables
      .filter((name) => !name.startsWith("group.") && name.toLowerCase().includes(needle))
      .map((name) => ({ group: g.name, name })),
  );
}

export const variableGroupLabel = (name: string, t: Translate) => {
  const kind = asNotificationKind(name);
  return kind ? t(kindLabelKey(kind)) : t("alert_templates.variableGroupCommon");
};

/** The `{` and the name typed before `column` on `line`, or null when the caret is not in one. */
export function openBraceBefore(
  line: string,
  column: number,
): { start: number; word: string } | null {
  const match = /\{([A-Za-z0-9_]*)$/.exec(line.slice(0, column - 1));
  return match ? { start: match.index + 1, word: match[1] } : null;
}

/** Monaco completion items for the body's `{` trigger, in picker order. */
export function variableCompletions(input: {
  groups: VariableGroup[];
  samples: Record<string, string> | null;
  kind: NotificationKind;
  t: Translate;
  itemKind: number;
  range: unknown;
  /** The end the token keeps, `}` or `:N}`; the caret lands after it. */
  suffix?: string;
  /** The name typed after `{`; the list is filtered here so Monaco keeps the group order. */
  query?: string;
}) {
  const { groups, samples, kind, t, itemKind, range, suffix = "}", query = "" } = input;
  return variableOptions(groups, query).map((option, index) => {
    const sample = samples?.[option.name]?.trim() ?? "";
    const description = !samples
      ? undefined
      : sample || String(t("alert_templates.emptyForKind", { kind: t(kindLabelKey(kind)) }));
    return {
      label: {
        label: `{${option.name}}`,
        detail: ` ${String(variableGroupLabel(option.group, t))}`,
        description,
      },
      kind: itemKind,
      insertText: `{${option.name}${suffix}`,
      // Every item matches the typed text equally, so `sortText` alone orders the list.
      filterText: `{${query}`,
      sortText: String(index).padStart(4, "0"),
      range,
    };
  });
}
