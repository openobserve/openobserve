// Copyright 2026 OpenObserve Inc.

import { raw, type I18nText } from "@/types/i18n";
import { EMPTY_TEXT_KEY, MISSING_VALUE_KEY, NULL_CELL_KEY } from "@/utils/query/fieldValueKeys";

export { isNullValue, MISSING_VALUE_KEY } from "@/utils/query/fieldValueKeys";

/** What a value row shows for its key: the missing value and a null or empty cell are blank so they never read like the text "null"; any other key is its own text. */
export const valueKeyLabel = (key: string): I18nText | undefined =>
  key === MISSING_VALUE_KEY || key === NULL_CELL_KEY || key === EMPTY_TEXT_KEY
    ? raw("")
    : undefined;

const alreadyAllowsNull = (condition: string, nullCondition: string): boolean => {
  const esc = nullCondition.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\bor\\s+${esc}\\s*\\)$`, "i").test(condition.trim());
};

/** One field's picked values as one condition: includes OR together, excludes AND onto them, wrapped so the page replaces it whole. */
export const joinValueConditions = (
  include: string[],
  exclude: string[],
  casing: "lower" | "upper" = "lower",
  nullCondition?: string,
): string => {
  const or = casing === "upper" ? " OR " : " or ";
  const and = casing === "upper" ? " AND " : " and ";
  const includePart = include.length > 1 ? `(${include.join(or)})` : (include[0] ?? "");
  // `f != 'c'` is unknown on a null row, so with null included each exclusion lets null through.
  const excludeParts =
    includePart && nullCondition
      ? exclude.map((condition) =>
          alreadyAllowsNull(condition, nullCondition)
            ? condition
            : `(${condition}${or}${nullCondition})`,
        )
      : exclude;
  if (!excludeParts.length) return includePart;
  if (!includePart && excludeParts.length === 1) return excludeParts[0];
  return `(${[includePart, ...excludeParts].filter(Boolean).join(and)})`;
};
