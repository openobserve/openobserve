import { shallowRef } from "vue";
import type { DeclareCandidate } from "@/services/incidents";
import type { IncidentCapture } from "@/utils/incidents/declare/capture";

export const lastDeclareCandidate = shallowRef<{
  org: string;
  path: string;
  capture: IncidentCapture;
  candidate: DeclareCandidate;
}>();

export function incidentMenuAnchor(event: Event, testId?: string): HTMLElement | undefined {
  const menu = event.target instanceof Element ? event.target.closest('[role="menu"]') : null;
  const triggerId = menu?.getAttribute("aria-labelledby");
  const trigger = triggerId ? document.getElementById(triggerId) : null;
  if (trigger) return trigger;
  if (testId) {
    return document.querySelector<HTMLElement>(`[data-test="${CSS.escape(testId)}"]`) ?? undefined;
  }
  return event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
}
