// Copyright 2026 OpenObserve Inc.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { computed, type Ref } from "vue";
import { useAlertListAutoResolve } from "@/components/alerts/useAlertListAutoResolve";
import type { AutoResolveSaved } from "@/services/autoresolve";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import {
  confirmDetectionDelete,
  detectionAutoResolveRow,
  type DetectionToDelete,
} from "@/utils/security/detectionAutoResolve";

const NONE: readonly AutoResolveSaved[] = [];

/** The AutoResolves of a page of detections: one read of every saved one, grouped by alert. */
export function useDetectionAutoResolve(canAuthor: Ref<boolean>) {
  const { t } = useI18nTyped();
  const needsAuthor = computed(() => t("siem.access.needsAuthor"));
  const list = useAlertListAutoResolve(() => !canAuthor.value, needsAuthor);

  const savedFor = (alert: Record<string, any> | null | undefined) =>
    alert?.id ? list.savedFor(String(alert.id)) : NONE;

  return {
    /** AutoResolve is on and the person may read it; otherwise the page draws nothing of it. */
    shown: computed(() => list.shown),
    /** The page's read failed for another reason than no access, so "none" would be a guess. */
    failed: computed(() => list.shown && list.unsure),
    reload: () => void list.reload(),
    /** The AutoResolve drawer for one detection, as `AlertAutoResolveDrawer` takes it. */
    drawer: computed(() => list.drawer),
    savedFor,
    open: (alert: Record<string, any>) => list.open(detectionAutoResolveRow(alert)),
    setOpen: (open: boolean) => list.setOpen(open),
    /** Shows the delete confirm through `ask`, again while a re-check on Delete finds a new AutoResolve. */
    confirmDelete: (
      detections: readonly DetectionToDelete[],
      ask: (warning: I18nText[]) => Promise<boolean>,
    ) => confirmDetectionDelete(detections, list, ask, t),
  };
}
