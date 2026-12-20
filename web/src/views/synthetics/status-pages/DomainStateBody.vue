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

<!-- What one custom domain row says under its name. It reads the view alone: the record comes
     from cname_target or txt_name, the sentence from serving_state, reason and warning. -->
<template>
  <p
    v-if="state === 'expired'"
    class="text-text-secondary text-sm"
    :data-test="`status-page-domain-expired-${d.id}`"
  >
    {{ t("statusPages.domains.expiredNote") }}
  </p>

  <template v-else>
    <!-- A problem and its deadline share one banner, so a row never stacks two. -->
    <OBanner
      v-if="(tone && line) || warning"
      :variant="tone === 'error' ? 'error-soft' : 'warning'"
      :icon="tone === 'error' ? 'error-outline' : 'warning'"
      role="status"
      dense
      :data-test="`status-page-domain-attention-${d.id}`"
    >
      <div class="flex flex-col gap-1">
        <div
          v-if="tone && line"
          class="flex flex-wrap items-center gap-x-2"
          :data-test="`status-page-domain-reason-${d.id}`"
        >
          <span>{{ nextStep ? `${say(line)} ${t(nextStep)}` : say(line) }}</span>
          <router-link
            v-if="d.serving_state === 'not_serving' && d.reason === 'plan_required'"
            :to="plansRoute"
            class="font-medium underline"
            :data-test="`status-page-domain-upgrade-btn-${d.id}`"
          >
            {{ t("billing.upgradeNow") }}
          </router-link>
        </div>
        <span v-if="nextTry" :data-test="`status-page-domain-next-try-${d.id}`">
          {{ say(nextTry) }}
        </span>
        <span v-if="warning" class="font-medium" :data-test="`status-page-domain-warning-${d.id}`">
          {{ say(warning) }}
        </span>
        <OButton
          v-if="canCheckAgain"
          variant="outline"
          size="sm"
          class="mt-1 self-start"
          :disabled="checking"
          :data-test="`status-page-domain-check-again-${d.id}`"
          @click="emit('check-again')"
        >
          {{ t("statusPages.domains.checkAgain") }}
        </OButton>
      </div>
    </OBanner>

    <p
      v-if="line && !tone"
      class="text-text-secondary text-sm"
      :data-test="`status-page-domain-reason-${d.id}`"
    >
      {{ say(line) }}
    </p>

    <p
      v-if="evidence.length"
      class="text-text-secondary text-xs"
      :data-test="`status-page-domain-evidence-${d.id}`"
    >
      {{ evidence.map(say).join(" ") }}
    </p>

    <OCollapsible
      v-if="kind"
      v-model="recordOpen"
      class="-mx-2"
      :label="t('statusPages.domains.recordToggle')"
      :data-test="`status-page-domain-record-toggle-${d.id}`"
    >
      <div class="flex flex-col gap-2 px-2 pt-1" :data-test="`status-page-domain-record-${d.id}`">
        <span
          v-if="showsRecordInstructions"
          class="text-text-heading text-sm font-medium"
          :data-test="kind === 'cname' ? `status-page-domain-cname-${d.id}` : undefined"
        >
          {{
            kind === "cname"
              ? t("statusPages.domains.cnameInstruction", {
                  domain: d.domain,
                  target: d.cname_target,
                })
              : t("statusPages.domains.recordInstructions")
          }}
        </span>

        <dl
          class="border-border-subtle rounded-default grid grid-cols-[max-content_minmax(0,1fr)_max-content] items-center gap-x-3 gap-y-1 border px-3 py-2"
        >
          <template v-for="field in recordFields" :key="field.id">
            <dt class="text-text-label text-xs font-medium">{{ t(field.label) }}</dt>
            <dd class="flex min-w-0">
              <OCode truncate class="min-w-0">{{ raw(field.value) }}</OCode>
            </dd>
            <dd>
              <OButton
                variant="ghost"
                size="icon-xs"
                icon-left="content-copy"
                :data-test="`status-page-domain-copy-${field.id}-${d.id}`"
                @click="field.copyValue"
              >
                <OTooltip side="bottom" :content="t(field.copy)" />
              </OButton>
            </dd>
          </template>
        </dl>

        <p
          v-if="kind === 'txt' || state === 'serving'"
          class="text-text-secondary text-xs"
          :data-test="`status-page-domain-keep-${kind === 'txt' ? 'record' : 'cname'}-${d.id}`"
        >
          {{
            t(
              kind === "txt"
                ? "statusPages.domains.keepRecord"
                : "statusPages.domains.keepCnameRecord",
            )
          }}
        </p>
        <p
          v-if="
            kind === 'cname' &&
            (state === 'pending' || (state === 'waiting_for_dns' && d.reason === 'no_record'))
          "
          class="text-text-secondary text-xs"
          :data-test="`status-page-domain-apex-${d.id}`"
        >
          {{ t("statusPages.domains.apexNote") }}
        </p>
        <p
          v-if="state === 'pending' && kind === 'txt'"
          class="text-text-secondary text-xs"
          :data-test="`status-page-domain-routing-${d.id}`"
        >
          {{ t("statusPages.domains.routingNote") }}
        </p>
      </div>
    </OCollapsible>

    <div v-if="state === 'pending' && kind" class="text-text-secondary flex flex-col gap-1 text-xs">
      <span v-if="d.expires_at" :data-test="`status-page-domain-expires-${d.id}`">
        {{ t("statusPages.domains.expiresAt", { date: fmt(d.expires_at) }) }}
      </span>
      <span :data-test="`status-page-domain-auto-verify-${d.id}`">
        {{ t("statusPages.domains.nextStepVerify", { seconds: verifyIntervalSeconds }) }}
      </span>
    </div>
  </template>

  <span
    v-if="stale"
    class="text-text-secondary text-xs italic"
    :data-test="`status-page-domain-stale-${d.id}`"
  >
    {{ t("statusPages.domains.staleNote") }}
  </span>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nKey } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OCode from "@/lib/core/Code/OCode.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useNow } from "@/composables/useNow";
import { copyToClipboard } from "@/utils/clipboard";
import type { StatusPageDomain } from "@/services/status_pages";
import { shownServingState } from "./statusPageBadges";
import {
  domainEvidence,
  domainMessage,
  domainNextStep,
  domainRecordKind,
  domainTone,
  domainWarning,
  formatDomainTime,
  isActsReason,
  isRecordAsked,
  isStateStale,
  type DomainText,
} from "./domainMessages";

const props = defineProps<{
  domain: StatusPageDomain;
  // Cloud picks a wording only; it never picks a state.
  cloud: boolean;
  orgIdentifier: string;
  checking: boolean;
}>();

const emit = defineEmits<{ "check-again": [] }>();

const { t } = useI18nTyped();
const store = useStore();
const now = useNow();

// Mirrors ZO_STATUS_PAGE_DOMAIN_VERIFY_INTERVAL's server-side default; the
// backend exposes no endpoint for it, so an operator override drifts from this.
const verifyIntervalSeconds = 30;

const d = computed(() => props.domain);
const state = computed(() => shownServingState(d.value));
const kind = computed(() => domainRecordKind(d.value));

const fmt = (us: number) => formatDomainTime(us, store.state.timezone);
const say = (text: DomainText) => t(text.key, text.named ?? {});

const line = computed(() => domainMessage(d.value, props.cloud, fmt));
const tone = computed(() => domainTone(d.value));
const nextStep = computed(() => domainNextStep(d.value, props.cloud));
const nextTry = computed<DomainText | null>(() =>
  isActsReason(d.value) && d.value.next_action_at
    ? {
        key: "statusPages.domains.reason.nextTry",
        named: { time: fmt(d.value.next_action_at) },
      }
    : null,
);
const warning = computed(() => domainWarning(d.value, fmt));
const evidence = computed(() => domainEvidence(d.value, fmt));
const stale = computed(() => isStateStale(d.value, now.value));
const canCheckAgain = computed(
  () =>
    state.value === "not_serving" && d.value.can_check_again && !!d.value.reason?.startsWith("ca_"),
);

// The instruction is shown while the claim is pending or waiting.
const showsRecordInstructions = computed(
  () => state.value === "pending" || state.value === "waiting_for_dns",
);

// The record is open while the row asks for it, and one click away once it only has to stay.
const recordOpen = ref(isRecordAsked(d.value));
watch(
  () => isRecordAsked(d.value),
  (asked) => {
    if (asked) recordOpen.value = true;
  },
);

interface RecordField {
  id: string;
  label: I18nKey;
  value: string;
  copy: I18nKey;
  copyValue: () => void;
}

const recordFields = computed<RecordField[]>(() => {
  if (kind.value === "cname") {
    return [
      {
        id: "cname-name",
        label: "statusPages.domains.cnameNameLabel",
        value: d.value.domain,
        copy: "statusPages.domains.copyCnameName",
        copyValue: () => copyRecord(d.value.domain, "statusPages.domains.cnameNameCopied"),
      },
      {
        id: "cname-value",
        label: "statusPages.domains.cnameValueLabel",
        value: d.value.cname_target ?? "",
        copy: "statusPages.domains.copyCnameValue",
        copyValue: () => copyRecord(d.value.cname_target, "statusPages.domains.cnameValueCopied"),
      },
    ];
  }
  if (kind.value === "txt") {
    return [
      {
        id: "txt-name",
        label: "statusPages.domains.txtNameLabel",
        value: d.value.txt_name ?? "",
        copy: "statusPages.domains.copyTxtName",
        copyValue: copyTxtName,
      },
      {
        id: "txt-value",
        label: "statusPages.domains.txtValueLabel",
        value: d.value.verification_token ?? "",
        copy: "statusPages.domains.copyTxtValue",
        copyValue: copyTxtValue,
      },
    ];
  }
  return [];
});

const plansRoute = computed(() => ({
  name: "plans",
  query: { org_identifier: props.orgIdentifier },
}));

function copyRecord(value: string | null, copied: I18nKey) {
  if (!value) return;
  copyToClipboard(value, t, { successMessage: t(copied) });
}

function copyTxtName() {
  copyRecord(d.value.txt_name, "statusPages.domains.txtNameCopied");
}

function copyTxtValue() {
  copyRecord(d.value.verification_token, "statusPages.domains.txtValueCopied");
}
</script>
