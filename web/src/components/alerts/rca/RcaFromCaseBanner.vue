<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<!-- A case escalated into this incident: an opened incident's analysis is the case's; a linked one keeps its own. -->
<!-- An empty case id means the incident's events have not said yet whether a case opened it. -->
<template>
  <div class="flex max-w-215 flex-col gap-3" data-test="rca-from-case">
    <p
      v-if="fromCase.state === 'loading'"
      role="status"
      class="text-text-secondary m-0 flex items-center gap-2 text-sm"
      data-test="rca-from-case-loading"
    >
      <OSpinner variant="dots" size="xs" />
      {{
        t(
          fromCase.id
            ? "alerts.incidents.rcaRun.fromCase.loading"
            : "alerts.incidents.rcaRun.fromCase.sourceLoading",
        )
      }}
    </p>
    <template v-else>
      <OBanner
        v-if="fromCase.id"
        variant="info"
        icon="link"
        dense
        inline-actions
        data-test="rca-from-case-banner"
      >
        <i18n-t
          :keypath="
            linked
              ? 'alerts.incidents.rcaRun.fromCase.linked'
              : 'alerts.incidents.rcaRun.fromCase.text'
          "
          tag="span"
          scope="global"
        >
          <template #case>
            <RouterLink :to="caseRoute" class="text-text-link font-semibold hover:underline">{{
              fromCase.title || t("alerts.incidents.rcaRun.fromCase.theCase")
            }}</RouterLink>
          </template>
        </i18n-t>
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            icon-left="open-in-new"
            data-test="rca-from-case-open"
            @click="router.push(caseRoute)"
          >
            {{ t("alerts.incidents.rcaRun.fromCase.open") }}
          </OButton>
        </template>
      </OBanner>
      <OBanner
        v-if="fromCase.state === 'failed'"
        variant="error-soft"
        icon="error"
        role="alert"
        inline-actions
        data-test="rca-from-case-failed"
      >
        <p class="text-banner-error-soft-text m-0 text-sm font-semibold">
          {{
            t(
              fromCase.id
                ? "alerts.incidents.rcaRun.fromCase.failed"
                : "alerts.incidents.rcaRun.fromCase.sourceFailed",
            )
          }}
        </p>
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            icon-left="refresh"
            data-test="rca-from-case-retry"
            @click="emit('retry')"
          >
            {{ t("common.retry") }}
          </OButton>
        </template>
      </OBanner>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink, useRouter } from "vue-router";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { useI18nTyped } from "@/types/i18n";
import type { RcaFromCase } from "./rcaLight";

const props = defineProps<{
  orgId: string;
  fromCase: RcaFromCase;
  /** The case was linked into an existing incident, which keeps its own analysis. */
  linked?: boolean;
}>();

const emit = defineEmits<{ retry: [] }>();

const { t } = useI18nTyped();
const router = useRouter();

const caseRoute = computed(() => ({
  name: "securityCases",
  query: { org_identifier: props.orgId, case: props.fromCase.id, tab: "analysis" },
}));
</script>
