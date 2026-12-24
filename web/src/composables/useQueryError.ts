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

/**
 * useQueryError — shared composable for parsing and classifying backend query errors.
 *
 * Used by logs, metrics, traces, dashboards, RUM, and alerts to produce a
 * consistent, human-readable error presentation from the raw backend response.
 *
 * Accepts MaybeRefOrGetter for all inputs so it works with:
 *   - defineProps() reactive objects  → pass getter:  () => props.errorCode
 *   - Vuex store / composable state   → pass computed: computed(() => searchObj.data.errorCode)
 *   - Static strings / numbers        → pass plain value directly
 *
 * Example:
 *   const err = useQueryError({
 *     errorCode: () => props.errorCode,
 *     errorMsg:  () => props.errorMsg,
 *     errorDetail: () => props.errorDetail,
 *   });
 */

import DOMPurify from "dompurify";
import { useStore } from "vuex";
import config from "@/aws-exports";
import { computed, ref, type ComputedRef, type Ref, type MaybeRefOrGetter, toValue } from "vue";
import { useI18nTyped, raw } from "@/types/i18n";
import type { I18nKey } from "@/types/i18n";
import type { IllustrationName } from "@/lib/core/EmptyState/illustrations/index";
import { explainQueryError, type QueryErrorExplanation } from "@/utils/query/queryErrorExplain";
import { useAlertCalibrationEnabled } from "@/composables/alertCalibration/useAlertCalibrationEnabled";
import { DIGEST_STREAM } from "@/components/alert_calibration/digests";

// ── Types ──────────────────────────────────────────────────────────────────

export interface QueryErrorInput {
  /** Backend error code. Accepts number, numeric string, or undefined (→ 0). */
  errorCode?: MaybeRefOrGetter<number | string | undefined>;
  /**
   * Raw error message from the backend. May contain HTML tags and an embedded
   * TraceID as <span class="text-subtitle1">TraceID: abc123</span>.
   */
  errorMsg?: MaybeRefOrGetter<string | undefined>;
  /** SQL parse positions, DataFusion detail, or other raw technical detail. */
  errorDetail?: MaybeRefOrGetter<string | undefined>;
  /** The SQL the error was raised for; lets the plain-language reading name what is missing. */
  query?: MaybeRefOrGetter<string | undefined>;
  /** The user's filter text, when the page wrapped it in its own SQL. */
  filter?: MaybeRefOrGetter<string | undefined>;
  /** Stream used as the example in plain-language hints. */
  streamName?: MaybeRefOrGetter<string | undefined>;
}

export interface QueryErrorResult {
  /** Normalized numeric error code (0 = generic). */
  errorCode: ComputedRef<number>;
  /** Plain text of the error message — HTML stripped, TraceID removed. */
  cleanMessage: ComputedRef<string>;
  /**
   * First sentence (≤ 160 chars) — safe to show inline without overwhelming
   * the UI when the backend appends the full list of valid field names.
   */
  summaryLine: ComputedRef<string>;
  /**
   * Everything beyond the summary line + raw errorDetail.
   * Shown in the collapsible "Show details" section.
   */
  detailBody: ComputedRef<string>;
  /** Whether there is expandable detail content. */
  hasDetail: ComputedRef<boolean>;
  /** Whether there is any displayable content at all. */
  hasAnyContent: ComputedRef<boolean>;
  /** TraceID extracted from the backend HTML response. */
  traceId: ComputedRef<string>;
  /** True for error codes where "Fix the query" is the right recovery action. */
  isQueryError: ComputedRef<boolean>;
  /** Default i18n title for the error code. */
  defaultTitle: ComputedRef<string>;
  /** Default i18n description for the error code. */
  defaultDescription: ComputedRef<string>;
  /** One plain sentence for a recognised error, or "" when the error is not recognised. */
  explanation: ComputedRef<string>;
  /** The hero illustration this code calls for, when it differs from the default. */
  illustration: ComputedRef<IllustrationName | undefined>;
  /** "error" when the code is a refusal, which the hero title shows in the error colour. */
  tone: ComputedRef<"error" | undefined>;
  /** The page a protected-stream refusal points at, picked by the refused stream. */
  protectedCard: ComputedRef<ProtectedCard | null>;
  /** UI toggle for the expandable detail section. */
  showDetail: Ref<boolean>;
  /** Copy all error detail to the clipboard. */
  copyErrorDetails: () => void;
}

export type ProtectedCard = "calibration" | "autoresolve";

// ── Constants ──────────────────────────────────────────────────────────────

export const AUTORESOLVE_RUNS_STREAM = "_o2_autoresolve_runs";

/** Error codes where "Fix the query" is the correct recovery action. */
export const QUERY_ERROR_CODES = new Set([20001, 20004, 20005, 20007, 20008]);

/** Per-code i18n keys. Falls back to generic keys for unknown codes. */
const ERROR_META: Record<
  number,
  { titleKey: I18nKey; descKey: I18nKey; illustration?: IllustrationName; tone?: "error" }
> = {
  20001: {
    titleKey: "queryError.sqlError",
    descKey: "queryError.sqlErrorDesc",
  },
  20002: {
    titleKey: "queryError.streamNotFound",
    descKey: "queryError.streamNotFoundDesc",
  },
  20003: {
    titleKey: "queryError.ftsNotConfigured",
    descKey: "queryError.ftsNotConfiguredDesc",
  },
  20004: {
    titleKey: "queryError.fieldNotFound",
    descKey: "queryError.fieldNotFoundDesc",
  },
  20005: {
    titleKey: "queryError.functionNotDefined",
    descKey: "queryError.functionNotDefinedDesc",
  },
  20006: {
    titleKey: "queryError.dataUnavailable",
    descKey: "queryError.dataUnavailableDesc",
  },
  20007: {
    titleKey: "queryError.dataTypeMismatch",
    descKey: "queryError.dataTypeMismatchDesc",
  },
  20008: {
    titleKey: "queryError.executionError",
    descKey: "queryError.executionErrorDesc",
  },
  // A refused stream this build cannot place gets PROTECTED_INTERNAL instead.
  20014: {
    titleKey: "queryError.protectedStream",
    descKey: "queryError.protectedStreamDesc",
    illustration: "lock",
    tone: "error",
  },
  10001: {
    titleKey: "queryError.serverError",
    descKey: "queryError.serverErrorDesc",
  },
};

// Without Alert Calibration (an OSS build, or turned off) the refusal names no feature the user lacks.
const PROTECTED_INTERNAL: (typeof ERROR_META)[number] = {
  titleKey: "queryError.protectedStreamInternal",
  descKey: "queryError.protectedStreamInternalDesc",
  illustration: "lock",
  tone: "error",
};

const PROTECTED_AUTORESOLVE: (typeof ERROR_META)[number] = {
  titleKey: "queryError.protectedStreamAutoResolve",
  descKey: "queryError.protectedStreamAutoResolveDesc",
  illustration: "lock",
  tone: "error",
};

// ── Composable ─────────────────────────────────────────────────────────────

export function useQueryError(input: QueryErrorInput): QueryErrorResult {
  const { t } = useI18nTyped();
  const showDetail = ref(false);

  // ── Input normalization ────────────────────────────────────────────────

  const errorCode = computed<number>(() => {
    const raw = toValue(input.errorCode);
    if (raw === undefined || raw === null) return 0;
    const n = typeof raw === "string" ? parseInt(raw, 10) : raw;
    return isNaN(n) ? 0 : n;
  });

  const rawMsg = computed<string>(() => toValue(input.errorMsg) ?? "");
  const rawDetail = computed<string>(() => toValue(input.errorDetail) ?? "");

  // ── Message extraction ─────────────────────────────────────────────────

  /**
   * TraceID embedded by the backend as:
   *   <span class="text-subtitle1">TraceID: abc123def456</span>
   */
  const traceId = computed<string>(() => {
    const match = rawMsg.value.match(/TraceID:\s*([a-f0-9A-F-]+)/i);
    return match ? match[1] : "";
  });

  /** Human-readable message — all HTML stripped, TraceID fragment removed. */
  const cleanMessage = computed<string>(() => {
    if (!rawMsg.value) return "";
    return DOMPurify.sanitize(rawMsg.value, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] })
      .replace(/TraceID:\s*[a-f0-9A-F-]+/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  });

  /**
   * First sentence of cleanMessage, capped at 160 chars.
   *
   * The backend often appends the full list of valid field names after the
   * first sentence (e.g. "No field named X. Valid fields are …"). Showing
   * only the first sentence keeps the summary line tight while the full list
   * is available in the expandable detail section.
   */
  const summaryLine = computed<string>(() => {
    const msg = cleanMessage.value;
    if (!msg) return "";
    const dotIdx = msg.indexOf(". ");
    if (dotIdx > 0 && dotIdx < 160) return msg.slice(0, dotIdx + 1);
    if (msg.length <= 160) return msg;
    return msg.slice(0, 157) + "…";
  });

  const explained = computed<QueryErrorExplanation | null>(() =>
    explainQueryError([cleanMessage.value, rawDetail.value].filter(Boolean).join("\n"), {
      query: toValue(input.query),
      filter: toValue(input.filter),
      streamName: toValue(input.streamName),
    }),
  );

  /**
   * Everything past the first sentence + the raw errorDetail.
   * Displayed in the collapsible "Show details" panel.
   */
  const detailBody = computed<string>(() => {
    // A recognised error shows its plain sentence instead, so the whole raw text moves here.
    if (explained.value) return [cleanMessage.value, rawDetail.value].filter(Boolean).join("\n\n");
    const msg = cleanMessage.value;
    const dotIdx = msg.indexOf(". ");
    const remainder = dotIdx > 0 && dotIdx < 160 ? msg.slice(dotIdx + 2).trim() : "";
    const parts = [remainder, rawDetail.value].filter(Boolean);
    return parts.join("\n\n");
  });

  const hasDetail = computed(() => detailBody.value.length > 0);

  const hasAnyContent = computed(() => !!(cleanMessage.value || rawDetail.value || traceId.value));

  // ── Classification ─────────────────────────────────────────────────────

  const isQueryError = computed(() => QUERY_ERROR_CODES.has(errorCode.value));

  // ── Title / description ────────────────────────────────────────────────

  const calibrationEnabled = useAlertCalibrationEnabled();
  const store = useStore() as { state?: { zoConfig?: Record<string, unknown> } } | undefined;
  // The nav gate's rule: without it the AutoResolve route does not exist.
  const autoresolveEnabled = computed(
    () => config.isEnterprise == "true" && store?.state?.zoConfig?.autoresolve_enabled === true,
  );
  // The server's refusal names the stream; Logs keeps it as detail and its picker names another.
  const refusedStream = computed(() => {
    const named = [rawMsg.value, rawDetail.value].join(" ");
    return named.match(/\bStream\s+([\w.-]+)\s+holds internal records/i)?.[1] ?? null;
  });
  const protectedCard = computed<ProtectedCard | null>(() => {
    if (errorCode.value !== 20014) return null;
    if (refusedStream.value === AUTORESOLVE_RUNS_STREAM) {
      return autoresolveEnabled.value ? "autoresolve" : null;
    }
    return refusedStream.value === DIGEST_STREAM && calibrationEnabled.value ? "calibration" : null;
  });
  const meta = computed<(typeof ERROR_META)[number]>(() => {
    if (protectedCard.value === "autoresolve") return PROTECTED_AUTORESOLVE;
    if (errorCode.value === 20014 && !protectedCard.value) return PROTECTED_INTERNAL;
    return (
      ERROR_META[errorCode.value] ?? {
        titleKey: "queryError.generic",
        descKey: "queryError.genericDesc",
      }
    );
  });
  const illustration = computed(() => meta.value.illustration);
  const tone = computed(() => meta.value.tone);

  const defaultTitle = computed(() => t(explained.value?.titleKey ?? meta.value.titleKey));
  const defaultDescription = computed(() => t(meta.value.descKey));
  const explanation = computed<string>(() =>
    explained.value ? t(explained.value.messageKey, explained.value.params) : "",
  );

  // ── Clipboard ──────────────────────────────────────────────────────────

  const copyErrorDetails = () => {
    const parts: string[] = [];
    if (cleanMessage.value) parts.push(cleanMessage.value);
    if (rawDetail.value) parts.push(rawDetail.value);
    // Not translated: this is the same "TraceID: <id>" marker the regexes above
    // parse out of the backend message, and support pastes it back verbatim.
    if (traceId.value) parts.push(raw(`TraceID: ${traceId.value}`));
    navigator.clipboard?.writeText(parts.join("\n"));
  };

  return {
    errorCode,
    cleanMessage,
    summaryLine,
    detailBody,
    hasDetail,
    hasAnyContent,
    traceId,
    isQueryError,
    defaultTitle,
    defaultDescription,
    explanation,
    illustration,
    tone,
    protectedCard,
    showDetail,
    copyErrorDetails,
  };
}
