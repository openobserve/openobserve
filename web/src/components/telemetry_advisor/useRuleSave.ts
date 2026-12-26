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

import { computed } from "vue";
import { useMutation } from "@tanstack/vue-query";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  serverMessage,
  type DraftToken,
  type FleetChoice,
  type RulePath,
  type RuleTarget,
} from "@/services/telemetry_advisor";
import { applyRuleMutation, trackRuleMutation } from "@/services/telemetry_advisor.queries";
import analytics from "@/services/product_analytics";

/** The Fleet edit whose diff the user read, on the draft it was made from. */
export interface FleetReady {
  choice: FleetChoice;
  token: DraftToken;
}

export interface RuleWrite {
  id: string;
  target: RuleTarget;
  keys?: Record<string, string>;
  path: RulePath;
  fleet?: FleetReady | null;
}

/** How far a label merge is from being saved. */
export type MergeStep =
  { state: "checking" | "failed" | "refused" | "existing" } | { state: "ready"; write: RuleWrite };

/** Writes a previewed rule, or registers one applied by hand, and says how it went. */
export function useRuleSave() {
  const { t } = useI18nTyped();
  const orgId = useOrgId();
  const track = useMutation(() => trackRuleMutation(orgId.value));
  const apply = useMutation(() => applyRuleMutation(orgId.value));
  const saving = computed(() => track.isPending.value || apply.isPending.value);

  /** Whether the rule is now tracked. */
  async function save({ id, target, keys, path, fleet }: RuleWrite): Promise<boolean> {
    try {
      if (path === "fleet" && fleet) {
        await apply.mutateAsync({
          id,
          target,
          keys,
          path,
          fleet: fleet.choice,
          expected: fleet.token,
        });
      } else if (path === "pipeline") {
        await apply.mutateAsync({ id, target, keys, path });
      } else {
        await track.mutateAsync({ id, target, path });
      }
      analytics.track("telemetry_advisor_rule_tracked", { kind: target.kind, path });
      const message =
        path === "fleet"
          ? target.kind === "aggregation"
            ? t("telemetryAdvisor.merge.draftSaved")
            : t("telemetryAdvisor.rule.draftSaved")
          : path === "pipeline"
            ? t("telemetryAdvisor.rule.pipelineSaved")
            : t("telemetryAdvisor.rule.tracked");
      toast({ message, variant: "success" });
      return true;
    } catch (error) {
      toast({
        message: t("telemetryAdvisor.rule.trackFailed", {
          message: raw(serverMessage(error) ?? ""),
        }),
        variant: "error",
      });
      return false;
    }
  }

  return { save, saving };
}
