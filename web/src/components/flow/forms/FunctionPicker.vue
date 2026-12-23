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

<!--
  "Pick a function" body for the pipeline Associate Function node.
  Presentation + logic only — the surrounding drawer + Save/Cancel lives in
  pipeline/NodeForm/AssociateFunction.vue, which reads the result via `submit()`.

  Behaviour:
   - Toggle between picking a saved function and creating one inline (AddFunction).
   - Read-only definition preview of the selected function.
   - "After Flattening" (RAF/RBF) toggle + guidelines.
   - Self-fetches the function list, VRL only: a pipeline cannot execute JS.

  ⚠️ The `data-test` hooks below (create-function-toggle,
  associate-function-select-function-input, associate-function-definition-section,
  associate-function-after-flattening-toggle) are the ORIGINAL names this markup
  had while it lived in pipeline/NodeForm/AssociateFunction.vue. The pipeline e2e
  suite locates by them, so they are a CONTRACT — keep them as-is.

  Props:
    initialName          — preselected function name (edit mode)
    initialAfterFlatten  — initial RAF/RBF value (default true)
    isUpdating           — lock the select (edit-an-existing-function mode)
    duplicateNames       — names that are already used → shows "already associated"

  Emits:
    expand(boolean)  — inline-create mode toggled (host can widen the drawer)
    created(fn)      — a new function was created inline

  Exposes:
    submit()  — { name, after_flatten } or null (and surfaces validation)
-->
<template>
  <div
    data-test="function-picker"
    class="flex w-full flex-col"
    :class="createNewFunction ? 'h-full min-h-0 gap-0' : 'gap-4'"
  >
    <OSpinner v-if="loading" size="md" class="mx-auto my-8" />

    <template v-else>
      <div class="flex items-center gap-3" :class="createNewFunction ? 'shrink-0 px-4 pt-4' : ''">
        <OSwitch
          v-model="createNewFunction"
          :label="t('flow.function.createNew')"
          data-test="create-function-toggle"
        />
        <!-- Saving here creates the function and drops the user back on the
             select form — surprising enough that it needs saying up front, so
             the note lives at the toggle, not at the save. -->
        <div
          v-if="createNewFunction"
          class="text-text-secondary text-sm"
          data-test="create-function-note"
        >
          ({{ t("alerts.newFunctionAssociationMsg") }})
        </div>
      </div>

      <OForm v-if="!createNewFunction" :form="form" class="flex flex-col gap-4">
        <!-- required + "already associated" are both enforced by the shared
             AssociateFunction schema, rendered inline on the field. -->
        <OFormSelect
          name="selectedFunction"
          :options="functionOptions"
          :label="t('flow.function.select')"
          required
          searchable
          :readonly="isUpdating"
          :disabled="isUpdating"
          data-test="associate-function-select-function-input"
        />

        <div
          v-if="selectedFunction && selectedDefinition"
          data-test="associate-function-definition-section"
          class="mt-4 mb-4"
        >
          <!-- Every colour below is a --color-* token, which already resolves per theme. -->
          <OCard
            class="function-definition-card border-border-default bg-surface-base rounded-default overflow-hidden border shadow-xs"
          >
            <OCardSection role="header" class="border-b-border-default bg-surface-subtle border-b">
              <div class="text-text-heading text-base font-semibold">
                {{ t("function.function_definition") }}
              </div>
            </OCardSection>
            <OSeparator />
            <OCardSection class="p-0">
              <div
                class="function-code-container bg-surface-subtle border-border-default relative max-h-[15.625rem] overflow-y-auto border"
              >
                <pre
                  class="text-compact text-text-code m-0 cursor-default border-0 bg-transparent p-4 font-mono leading-normal font-normal break-words whitespace-pre-wrap select-text"
                  >{{ selectedDefinition }}</pre>
              </div>
            </OCardSection>
          </OCard>
        </div>

        <div class="flex w-full flex-col gap-3">
          <OFormSwitch
            name="afterFlattening"
            :label="t('flow.function.flatten')"
            data-test="associate-function-after-flattening-toggle"
          />
          <!-- The border matters in LIGHT mode so the near-white fill doesn't read unstyled. -->
          <div
            class="bg-banner-warning-bg border-banner-warning-border text-banner-warning-text rounded-default flex w-full flex-col gap-2 border p-3"
          >
            <div class="text-sm">
              {{ t("flow.function.guidelinesTitle") }}
            </div>
            <div class="flex flex-col gap-1 text-sm">
              <div class="flex items-start gap-2">
                <OIcon name="info" size="sm" class="text-status-warning-text mt-0.5 shrink-0" />
                <span>
                  <span class="text-text-link font-bold">{{ t("flow.function.rbf") }}</span>
                  {{ t("flow.function.rbfDesc") }}
                </span>
              </div>
              <div class="flex items-start gap-2">
                <OIcon name="info" size="sm" class="text-status-warning-text mt-0.5 shrink-0" />
                <span>
                  <span class="text-text-link font-bold">{{ t("flow.function.raf") }}</span>
                  {{ t("flow.function.rafDesc") }}
                </span>
              </div>
            </div>
          </div>
        </div>
      </OForm>

      <!-- ALWAYS a fresh function. AddFunction's `is-updated` means "editing an
           EXISTING function" (disables its name input), which is a different thing
           from editing the NODE — never feed it our `isUpdating`. -->
      <div v-if="createNewFunction" class="flow-add-function min-h-0 w-full flex-1">
        <AddFunction
          :is-updated="false"
          :height-offset="75"
          forced-language="vrl"
          dock-host
          @update:list="onFunctionCreation"
          @cancel:hideform="cancelFunctionCreation"
        />
      </div>
    </template>
  </div>
</template>

<script lang="ts" setup>
import { computed, defineAsyncComponent, nextTick, onMounted, ref, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import {
  makeAssociateFunctionSchema,
  type AssociateFunctionForm,
} from "@/components/pipeline/NodeForm/AssociateFunction.schema";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { functionsQuery } from "@/services/jstransform.queries";
import { queryClient } from "@/composables/query/queryClient";
import { isVrlFunction } from "@/utils/functionLanguage";

const AddFunction = defineAsyncComponent(() => import("@/components/functions/AddFunction.vue"));

const props = withDefaults(
  defineProps<{
    initialName?: string;
    initialAfterFlatten?: boolean;
    isUpdating?: boolean;
    duplicateNames?: string[];
  }>(),
  {
    initialName: "",
    initialAfterFlatten: true,
    isUpdating: false,
    duplicateNames: () => [],
  },
);

const emit = defineEmits<{
  (e: "expand", value: boolean): void;
  (e: "created", fn: any): void;
}>();

const { t } = useI18nTyped();
const store = useStore();

const loading = ref(false);
const functionOptions = ref<string[]>([]);
const functionDefs = ref<Record<string, string>>({});

const createNewFunction = ref(false);

watch(createNewFunction, (v) => emit("expand", v));

// Owned here so the definition preview can read the live selection reactively.
// The shared AssociateFunction schema enforces required (min(1)) and "already
// associated" (superRefine over duplicateNames), both rendered inline on the select.
const validated = ref<AssociateFunctionForm | null>(null);

const form = useOForm<AssociateFunctionForm>({
  defaultValues: {
    selectedFunction: props.initialName || "",
    afterFlattening: props.initialAfterFlatten,
  },
  schema: makeAssociateFunctionSchema(
    t,
    () => props.duplicateNames,
    () => props.isUpdating,
  ),
  onSubmit: (values) => {
    validated.value = values;
  },
});

const selectedFunction = form.useStore((s: any) => s.values?.selectedFunction ?? "");

const selectedDefinition = computed(() => functionDefs.value[selectedFunction.value] || "");

// A function save anywhere goes through saveFunctionMutation, which expires this list, so the post-save reload reads fresh.
const getFunctions = async () => {
  loading.value = true;
  try {
    const list = await queryClient.fetchQuery(
      functionsQuery(store.state.selectedOrganization.identifier),
    );
    const names: string[] = [];
    const defs: Record<string, string> = {};
    (list || []).forEach((func: any) => {
      if (isVrlFunction(func)) {
        names.push(func.name);
        defs[func.name] = func.function;
      }
    });
    functionOptions.value = names.sort((a, b) => a.localeCompare(b));
    functionDefs.value = defs;
  } catch (e) {
    toast({ variant: "error", message: t("flow.function.loadError") });
  } finally {
    loading.value = false;
  }
};

onMounted(getFunctions);

const onFunctionCreation = async (fn: any) => {
  createNewFunction.value = false;
  emit("created", fn);
  await getFunctions();
  await nextTick();
  // Push the just-created function into the form (the select re-mounts with it).
  if (fn?.name) form.setFieldValue("selectedFunction", fn.name);
};

// Inline editor back/cancel: return to the picker (don't close the host drawer).
const cancelFunctionCreation = () => {
  createNewFunction.value = false;
};

// Host bridge: validate through the schema and return the node payload, or null
// when invalid (OForm renders required / already-associated inline on the field).
const submit = async () => {
  if (createNewFunction.value) return null; // still in the inline editor
  validated.value = null;
  await form.handleSubmit();
  const values = validated.value as AssociateFunctionForm | null;
  if (!values?.selectedFunction) return null;
  return { name: values.selectedFunction, after_flatten: !!values.afterFlattening };
};

defineExpose({ submit, createNewFunction, form });
</script>
