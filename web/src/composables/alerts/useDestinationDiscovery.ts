// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import { PREBUILT_DESTINATION_TYPES, detectPrebuiltType } from "@/utils/prebuilt-templates";
import { isSlackAppDestination, isSlackWebhookDestination } from "@/utils/slackAppDestination";

const SUGGESTED_MAX = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const SLACK = raw("Slack");

/** The destination picker's Suggested names, in order, and each destination's second line. */
export interface DestinationHints {
  suggested: string[];
  details: Record<string, I18nText>;
}

interface DestinationLike {
  name?: string;
  type?: string;
  url?: string;
  destination_type_name?: string | null;
  template?: string | null;
  metadata?: unknown;
}

interface AlertRow {
  stream_type?: string | null;
  stream_name?: string | null;
  folder_id?: string;
  destinations?: string[];
}

interface Usage {
  stream: number;
  folder: number;
  org: number;
}

/** What a destination is, from its own fields: Slack, PagerDuty, Email, Webhook and so on. */
export function destinationType(destination: DestinationLike, t: TranslateFn): I18nText {
  if (isSlackAppDestination(destination))
    return t("slackApp.destination.appTile", { product: SLACK });
  const prebuilt = detectPrebuiltType(destination);
  const known = PREBUILT_DESTINATION_TYPES.find((type) => type.id === prebuilt);
  if (known) return raw(known.name);
  if (isSlackWebhookDestination(destination as Parameters<typeof isSlackWebhookDestination>[0]))
    return t("slackApp.destination.webhookTile", { product: SLACK });
  if (destination.type === "email") return t("components.badge.destinationType.email");
  if (destination.type === "sns") return raw("SNS");
  return t("components.badge.destinationType.webhook");
}

/** Alerts sending to each destination: on the given stream, in the given folder, and in the whole org. */
export function destinationUsage(
  alerts: readonly AlertRow[],
  stream: { type?: string; name?: string },
  folderId: string,
): Map<string, Usage> {
  const usage = new Map<string, Usage>();
  for (const alert of alerts) {
    const onStream =
      !!stream.name && alert?.stream_type === stream.type && alert?.stream_name === stream.name;
    for (const name of new Set(alert?.destinations ?? [])) {
      const entry = usage.get(name) ?? { stream: 0, folder: 0, org: 0 };
      entry.org += 1;
      if (onStream) entry.stream += 1;
      if (alert.folder_id === folderId) entry.folder += 1;
      usage.set(name, entry);
    }
  }
  return usage;
}

function pickReason(times: number[], nowMs: number, t: TranslateFn): I18nText {
  const week = times.filter((at) => nowMs - at <= 7 * DAY_MS).length;
  if (week) return t("alerts.destinationPicker.pickedThisWeek", { count: week }, week);
  if (times.some((at) => nowMs - at <= 14 * DAY_MS))
    return t("alerts.destinationPicker.pickedLastWeek");
  return t(
    "alerts.destinationPicker.pickedThisMonth",
    { count: times.length },
    times.length,
  );
}

/**
 * Up to three destinations to offer first: used on the selected stream, then in this folder, then
 * the user's past picks, then anywhere in the org. Every row reads "<type> · <reason>"; without
 * usage rows (still loading, or no access) a row shows only its type.
 */
export function destinationHints(
  destinations: readonly (DestinationLike | null | undefined)[],
  signals: {
    usage?: Map<string, Usage>;
    /** Pick times (ms) per destination, already pruned to 30 days. */
    picks?: Record<string, number[]>;
    nowMs: number;
  },
  t: TranslateFn,
): DestinationHints {
  const { usage, picks = {}, nowMs } = signals;
  const named = destinations.filter((d): d is DestinationLike & { name: string } => !!d?.name);
  const available = new Set(named.map((d) => d.name));
  const reasons = new Map<string, I18nText>();
  const add = (name: string, reason: I18nText) => {
    if (reasons.size < SUGGESTED_MAX && available.has(name) && !reasons.has(name))
      reasons.set(name, reason);
  };
  const used = [...(usage ?? new Map<string, Usage>()).entries()];
  const tier = (key: keyof Usage, reasonKey: I18nKey) =>
    used
      .filter(([, u]) => u[key] > 0)
      .sort(([, a], [, b]) => b[key] - a[key])
      .forEach(([name, u]) => add(name, t(reasonKey, { count: u[key] }, u[key])));

  tier("stream", "alerts.destinationPicker.usedOnStream");
  tier("folder", "alerts.destinationPicker.usedInFolder");
  const weekCount = (times: number[]) => times.filter((at) => nowMs - at <= 7 * DAY_MS).length;
  Object.entries(picks)
    .filter(([, times]) => times.length)
    .sort(
      ([, a], [, b]) =>
        weekCount(b) - weekCount(a) || b.length - a.length || Math.max(...b) - Math.max(...a),
    )
    .forEach(([name, times]) => add(name, pickReason(times, nowMs, t)));
  tier("org", "alerts.destinationPicker.usedInOrg");

  const details: Record<string, I18nText> = {};
  for (const destination of named) {
    const type = destinationType(destination, t);
    const count = usage?.get(destination.name)?.org ?? 0;
    const reason =
      reasons.get(destination.name) ??
      (!usage
        ? undefined
        : count
          ? t("alerts.destinationPicker.usedInOrg", { count }, count)
          : t("alerts.destinationPicker.notUsed"));
    details[destination.name] = reason
      ? t("alerts.destinationPicker.row", { type, reason })
      : type;
  }
  return { suggested: [...reasons.keys()], details };
}
