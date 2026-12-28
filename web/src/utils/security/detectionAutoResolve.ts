// Copyright 2026 OpenObserve Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AlertListAutoResolveRow } from "@/components/alerts/useAlertListAutoResolve";
import { autoresolveErrorStatus, type AutoResolveSaved } from "@/services/autoresolve";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { savedByAlert } from "@/utils/autoresolve/alertAutoResolve";
import { andList } from "@/utils/autoresolve/autoresolveText";

/** A detection being deleted, named by its rule title as the list shows it. */
export interface DetectionToDelete {
  alertId: string;
  title: string;
}

/** The AutoResolves of one alert. */
export type SavedFor = (alertId: string) => readonly AutoResolveSaved[];

/** The page's read of every saved AutoResolve, as a delete needs it. */
export interface DetectionSavedRead {
  /** AutoResolve is on for this server and org. */
  enabled: boolean;
  reload: () => Promise<{ data?: readonly AutoResolveSaved[]; isError: boolean; error: unknown }>;
}

const NONE: readonly AutoResolveSaved[] = [];

/** A detection's alert as the alert list's AutoResolve reads a row: the id is `id`, the folder `folder_id`. */
export const detectionAutoResolveRow = (alert: Record<string, any>): AlertListAutoResolveRow => ({
  alert_id: String(alert.id ?? ""),
  name: String(alert.name ?? ""),
  alert_type: alert.alert_type,
  is_real_time: alert.is_real_time,
  folder_name: { id: alert.folder_id ? String(alert.folder_id) : undefined },
});

/** What starts from each alert, read fresh for a delete; null when it cannot be known. */
const savedForDelete = async (read: DetectionSavedRead): Promise<SavedFor | null> => {
  if (!read.enabled) return () => NONE;
  const fresh = await read.reload();
  if (fresh.isError) {
    // A 404 is a server without AutoResolve; a 403 hides AutoResolves that may still start.
    return autoresolveErrorStatus(fresh.error) === 404 ? () => NONE : null;
  }
  const byAlert = savedByAlert(fresh.data ?? NONE);
  return (alertId) => byAlert.get(alertId) ?? NONE;
};

/** Each AutoResolve that starts from a detection being deleted, as `alertId/savedId`. */
const startsFrom = (detections: readonly DetectionToDelete[], savedFor: SavedFor) =>
  new Set(
    detections.flatMap((d) => savedFor(d.alertId).map((saved) => `${d.alertId}/${saved.id}`)),
  );

// An unknown warning already covers every AutoResolve; a named one misses any it did not name.
const missedBy = (
  detections: readonly DetectionToDelete[],
  shown: SavedFor | null,
  now: SavedFor | null,
) => {
  if (!shown) return false;
  if (!now) return true;
  const named = startsFrom(detections, shown);
  return [...startsFrom(detections, now)].some((link) => !named.has(link));
};

/** Asks until a re-check on Delete finds nothing the confirmed warning missed; false when cancelled. */
export const confirmDetectionDelete = async (
  detections: readonly DetectionToDelete[],
  read: DetectionSavedRead,
  ask: (warning: I18nText[]) => Promise<boolean>,
  t: TranslateFn,
): Promise<boolean> => {
  let shown = await savedForDelete(read);
  for (;;) {
    if (!(await ask(detectionDeleteWarning(detections, shown, t)))) return false;
    const now = await savedForDelete(read);
    if (!missedBy(detections, shown, now)) return true;
    shown = now;
  }
};

/** The delete confirm's warning paragraphs: none when no AutoResolve starts from what is deleted. */
export const detectionDeleteWarning = (
  detections: readonly DetectionToDelete[],
  savedFor: SavedFor | null,
  t: TranslateFn,
): I18nText[] => {
  if (!savedFor) {
    return [
      t(
        "alerts.autoresolve.detection.deleteUnknown",
        { count: detections.length },
        detections.length,
      ),
    ];
  }
  const starting = detections
    .map((d) => ({ title: d.title, names: savedFor(d.alertId).map((saved) => saved.name) }))
    .filter((d) => d.names.length);
  if (!starting.length) return [];
  if (detections.length === 1) {
    const names = starting[0].names;
    return [
      t(
        "alerts.autoresolve.detection.deleteWarning",
        { count: names.length, names: andList(names, t) },
        names.length,
      ),
    ];
  }
  return [
    ...starting.map(({ title, names }) =>
      t(
        "alerts.autoresolve.detection.bulkDeleteLine",
        { detection: raw(title), count: names.length, names: andList(names, t) },
        names.length,
      ),
    ),
    t("alerts.autoresolve.detection.bulkDeleteTail"),
  ];
};
