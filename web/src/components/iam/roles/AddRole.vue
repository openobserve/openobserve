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
  <ODialog
    data-test="add-role-dialog"
    :open="open"
    size="sm"
    :title="t('iam.addRole')"
    :primaryButtonLabel="t('alerts.save')"
    :secondaryButtonLabel="t('alerts.cancel')"
    form-id="add-role-form"
    @click:secondary="emits('update:open', false)"
    @update:open="emits('update:open', $event)"
  >
    <div data-test="add-role-section">
      <OForm
        id="add-role-form"
        :schema="addRoleSchema"
        :default-values="addRoleDefaults"
        @submit="saveRole"
      >
        <OFormInput
          name="name"
          :label="t('common.name')"
          required
          class="showLabelOnTop mt-2"
          :maxlength="100"
          data-test="add-role-rolename-input-btn"
          :help-text="t('iam.nameHelpText')"
        />

        <div data-test="add-role-start-from-section" class="mt-4">
          <OFormSelect
            name="startFrom"
            :label="t('iam.role.startFrom.label')"
            :options="startFromOptions"
            :searchable="false"
            width="full"
            data-test="add-role-start-from-select"
          />
        </div>
      </OForm>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { useMutation } from "@tanstack/vue-query";
import { createRoleMutation } from "@/services/iam.queries";
import analytics from "@/services/product_analytics";
import { useOrgId } from "@/composables/query/useOrgId";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import { computed, type PropType } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useReo } from "@/services/reodotdev_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { isStartFrom, makeAddRoleSchema, type AddRoleForm } from "./AddRole.schema";
import { JOB_PRESETS } from "./jobPresets";

const { t } = useI18nTyped();
const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  role: {
    type: Object,
    default: () => null,
  },
  org_identifier: {
    type: String,
    default: "",
  },
  /** Names already in the org, so a duplicate is refused before the request. */
  existingRoles: {
    type: Array as PropType<string[]>,
    default: () => [],
  },
  /** Preset chosen when the dialog opens, from a deep link. */
  startFrom: {
    type: String,
    default: "",
  },
});

const emits = defineEmits(["update:open", "added:role"]);

const { track } = useReo();

// The selected preset is form-owned; EditRole seeds it from ?preset= once the role exists.
const startFromOptions = computed(() => [
  { label: t("iam.role.startFrom.custom"), value: "custom" },
  { label: t("iam.role.startFrom.readonly"), value: "readonly" },
  { label: t("iam.role.startFrom.dbm"), value: "dbm" },
  { label: t("iam.role.startFrom.k8s"), value: "k8s" },
  { label: t("iam.role.startFrom.rum_viewer"), value: "rum_viewer" },
  { label: t("iam.role.startFrom.rum_editor"), value: "rum_editor" },
  ...JOB_PRESETS.map((preset) => ({ label: t(preset.titleKey), value: preset.id })),
]);

const addRoleSchema = makeAddRoleSchema(t, () => props.existingRoles);

// The OForm owns `name` + `startFrom`. The ODialog unmounts its body on close +
// remounts fresh on open, so this typed computed re-seeds `:default-values` each
// open (the optional `role` prop prefills the name; startFrom resets to "custom").
// No local model / watch.
const addRoleDefaults = computed((): AddRoleForm => ({
  name: props.role?.name ?? "",
  startFrom: isStartFrom(props.startFrom) ? props.startFrom : "custom",
}));

// Plain async @submit handler — the validated `value` is the source of truth.
// The schema validates the trimmed name; trim again here so the saved value
// matches (mirrors the old `v-model.trim`). `saveRole` always calls createRole
// (even when prefilled in edit mode) — behavior preserved from the original.
// Emits the "start from" preset so AppRoles can seed EditRole's permissions.
const orgId = useOrgId();
const createRoleMutation_ = useMutation(() => createRoleMutation(orgId.value));

const saveRole = async (value: AddRoleForm) => {
  const name = value.name.trim();
  try {
    // The mutation declares the scope it drops; this component never names a cache.
    await createRoleMutation_.mutateAsync(name);
    analytics.track("role_created");
    emits("update:open", false);
    emits("added:role", { role_name: name, startFrom: value.startFrom });
    toast({
      message: t("iam.addRolePage.roleCreated", { name }),
      variant: "success",
    });
  } catch (err: any) {
    if (err.response?.status != 403) {
      toast({
        message: err?.response?.data?.message || t("iam.addRolePage.createFailed"),
        variant: "error",
      });
    }
    console.log(err);
  }

  track("Button Click", {
    button: "Save Role",
    page: "Add Role",
  });
};
</script>
