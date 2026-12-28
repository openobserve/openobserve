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

<template>
  <OFormSection
    variant="plain"
    :title="t('supportSessions.request.title')"
    :description="t('supportSessions.request.description')"
    data-field="request"
    data-test="support-sessions-request"
  >
    <OForm :form="form" class="flex flex-col gap-3">
      <div class="flex items-start gap-4 @max-2xl/page:flex-col">
        <div
          class="flex w-85 shrink-0 flex-col gap-1 @max-2xl/page:w-full"
          data-field="request_org"
        >
          <OFormSelect
            name="org"
            :label="t('supportSessions.request.org')"
            :placeholder="t('supportSessions.request.orgPlaceholder')"
            :help-text="orgsFailed ? undefined : t('supportSessions.request.orgHelp')"
            :options="orgs"
            :loading="orgsLoading"
            searchable
            required
            data-test="support-sessions-request-org"
          >
            <template v-if="orgsFailed" #empty>
              {{ t("supportSessions.request.orgsFailed") }}
            </template>
          </OFormSelect>
          <span
            v-if="orgsFailed"
            class="text-select-error-text text-xs leading-snug"
            role="alert"
            data-test="support-sessions-request-org-failed"
          >
            {{ t("supportSessions.request.orgsFailed") }}
            <OButton
              variant="link"
              size="xs"
              data-test="support-sessions-request-org-retry"
              @click="emit('retry-orgs')"
            >
              {{ t("supportSessions.request.orgsRetry") }}
            </OButton>
          </span>
        </div>
        <div class="min-w-0 flex-1 @max-2xl/page:w-full" data-field="request_reason">
          <OFormTextarea
            name="reason"
            :label="t('supportSessions.request.reason')"
            :placeholder="t('supportSessions.request.reasonPlaceholder')"
            :help-text="t('supportSessions.request.reasonHelp')"
            :maxlength="REASON_MAX"
            :rows="2"
            required
            data-test="support-sessions-request-reason"
          />
        </div>
      </div>
      <div class="border-border-default -mx-4 -mb-3 flex items-center gap-3 border-t px-4 py-2.5">
        <OIcon name="info-outline" size="sm" class="text-text-secondary shrink-0" />
        <span class="text-text-secondary flex-1 text-xs">
          {{ t("supportSessions.request.footnote") }}
        </span>
        <OButton
          type="submit"
          variant="primary"
          size="sm-action"
          data-test="support-sessions-request-send"
        >
          {{ t("supportSessions.request.send") }}
        </OButton>
      </div>
    </OForm>
  </OFormSection>
</template>

<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import type { SelectOptionInput } from "@/lib/forms/Select/OSelect.types";
import {
  makeSupportRequestSchema,
  REASON_MAX,
  type SupportRequestForm,
} from "./SupportSessions.schema";

const props = defineProps<{
  orgs: SelectOptionInput[];
  orgsLoading: boolean;
  orgsFailed: boolean;
  /** Resolves true once the request is stored; the form then clears. */
  send: (_org: string, _reason: string) => Promise<boolean>;
}>();

const emit = defineEmits<{ (_e: "retry-orgs"): void }>();

const { t } = useI18nTyped();

const EMPTY: SupportRequestForm = { org: "", reason: "" };

const form = useOForm<SupportRequestForm>({
  defaultValues: EMPTY,
  schema: makeSupportRequestSchema(t),
  onSubmit: async (value) => {
    if (await props.send(value.org, value.reason.trim())) form.reset(EMPTY);
  },
});

/** Request again: the same organization and reason, ready to send. */
function fill(org: string, reason: string) {
  form.reset({ org, reason });
}

defineExpose({ fill });
</script>
