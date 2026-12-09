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

import { computed, inject } from "vue";
import { useRouter } from "vue-router";

import {
  assistantEvidenceHostKey,
  type AssistantTurnView,
  type StepFacts,
} from "@/composables/assistant/pure";
import { trackAssistant } from "@/services/assistantAnalytics";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { explorerOf, explorerTarget } from "@/utils/assistant/explorerRoutes";

import { explorerLabel } from "./evidenceText";

/** Open in Logs for a step's query, shared by the steps trail and the Sources list. */
export function useStepOpen(turn: () => AssistantTurnView | null, readonly: boolean) {
  const { t } = useI18nTyped();
  const router = useRouter();
  const evidence = readonly ? null : inject(assistantEvidenceHostKey, null);

  // A live chat opens in this tab like a query card's Open, so the chat stays with the page.
  const opensInNewTab = computed(
    () => !evidence || !turn()?.sid || evidence.prefersNewTab() === true,
  );

  function canOpen(step: StepFacts): boolean {
    const language = step.query?.language;
    const own = evidence?.currentOrg();
    return (
      turn()?.openable !== false &&
      (language === "sql" || language === "promql") &&
      (!own || !step.query?.org || own === step.query.org)
    );
  }

  function hrefOf(step: StepFacts): string | undefined {
    if (!step.query || !router) return undefined;
    return router.resolve(explorerTarget(step.query, explorerOf(step.query), String(Date.now())))
      .href;
  }

  function openLabel(step: StepFacts): I18nText {
    const explorer = explorerLabel(step.query ? explorerOf(step.query) : "logs", t);
    return t("assistant.query.open", { explorer });
  }

  // Ctrl/⌘, Shift and middle clicks keep the browser's own new-tab behaviour; the applier tracks its own opens.
  function onOpen(event: MouseEvent, step: StepFacts): void {
    const sid = turn()?.sid;
    const modified = event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1;
    if (opensInNewTab.value || modified || !sid || !evidence || !step.query) {
      trackAssistant("ai_evidence_action", { action: "open_explorer", block_kind: "query" });
      return;
    }
    event.preventDefault();
    void evidence.dispatch(sid, {
      kind: "open_in_explorer",
      query: step.query,
      explorer: explorerOf(step.query),
    });
  }

  return { opensInNewTab, canOpen, hrefOf, openLabel, onOpen };
}
