import { toast } from "@/lib/feedback/Toast/useToast";
import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

export function splitCsv(value: string) {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function extractTemplateVariables(template: string) {
  const variables = new Set<string>();
  const matcher = /\{\{\s*([\w.]+)\s*\}\}/g;
  let match = matcher.exec(template);
  while (match) {
    variables.add(match[1]);
    match = matcher.exec(template);
  }
  return [...variables];
}

export function formatTemplateVariable(variable: string) {
  return `{{ ${variable} }}`;
}

export function defaultTestValue(variable: string, t: TranslateFn) {
  if (variable === "input") return t("onlineEvals.scorerTestSampleInput");
  if (variable === "output") return t("onlineEvals.scorerTestSampleOutput");
  if (variable === "context") return t("onlineEvals.scorerTestSampleContext");
  if (variable === "metadata") return "{}";
  if (variable === "trace.id") return "test_trace_123";
  if (variable === "span.id") return "test_span_456";
  return "";
}

/** "12s ago" / "5m ago" / "3h ago" / "2d ago"; "—" for a future or invalid time. */
export function relativeTime(timestampMs: number, t: TranslateFn): string {
  const diff = Date.now() - timestampMs;
  if (diff < 0 || !Number.isFinite(diff)) return "—";
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return t("refreshButton.secondsAgo", { sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return t("refreshButton.minutesAgo", { min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t("refreshButton.hoursAgo", { h: hr });
  const day = Math.floor(hr / 24);
  return t("onlineEvals.quality.overview.relativeTime.daysAgo", { day });
}

const ERROR_KIND_LABELS: Record<string, I18nKey> = {
  provider_auth: "onlineEvals.job.errorKinds.providerAuth",
  rate_limited: "onlineEvals.job.errorKinds.rateLimited",
  timeout: "onlineEvals.job.errorKinds.timeout",
  provider_5xx: "onlineEvals.job.errorKinds.provider5xx",
  parse_error: "onlineEvals.job.errorKinds.parseError",
  mapping_error: "onlineEvals.job.errorKinds.mappingError",
  scorer_missing: "onlineEvals.job.errorKinds.scorerMissing",
  execution_error: "onlineEvals.job.errorKinds.executionError",
};

/** Known judge error kinds get a translated label; a kind from a newer server shows as-is. */
export function errorKindLabel(kind: string, t: TranslateFn): I18nText {
  const key = ERROR_KIND_LABELS[kind];
  return key ? t(key) : raw(kind);
}

export function showError(err: any, fallback: string) {
  toast({
    variant: "error",
    message: err?.response?.data?.message || err?.message || fallback,
  });
}
