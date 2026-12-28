<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed, onBeforeUnmount } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { useSecurityAccess } from "@/composables/security/useSecurityAccess";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormFile from "@/lib/forms/File/OFormFile.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import threatIntel, { type IntelTable } from "@/services/threat_intel";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import securityIntel, {
  MAX_LIST_INDICATORS,
  type ValidateResponse,
} from "@/services/securityIntel";
import {
  INTEL_SEVERITIES,
  MAX_IMPORT_BYTES,
  indicatorsFromCsv,
  intelTableName,
} from "@/utils/security/intel";
import {
  intelImportDefaults,
  makeIntelImportSchema,
  type IntelImportForm,
} from "./SecurityIntelImportDialog.schema";

const props = defineProps<{
  open: boolean;
  mode: "file" | "url";
  tables: IntelTable[];
  /** `type:indicator` keys already in each list, for de-duplication. */
  existingKeys: Record<string, string[]>;
  /** Lists whose stored rows or feed status the page could not confirm; nothing may be appended. */
  unwritableTables: string[];
  /** The page's list inventory is loaded; until then nothing about the target is known. */
  ready: boolean;
}>();
const emit = defineEmits<{ "update:open": [open: boolean]; saved: [table: string] }>();

const { t } = useI18nTyped();
const store = useStore();
// Writing intel lists is authoring; the server refuses it without the grant too.
const { canAuthor } = useSecurityAccess();
const shown = computed(() => props.open && canAuthor.value);
const { confirm } = useConfirmDialog();
const FORM_ID = "security-intel-import-form";
let disposed = false;
onBeforeUnmount(() => (disposed = true));
/** The page closed or the org changed since `org` was pinned, so a write would land elsewhere. */
const stale = (org: string) => disposed || store.state.selectedOrganization?.identifier !== org;

const schema = makeIntelImportSchema(t, () => props.mode);
const defaults = computed(() =>
  intelImportDefaults(props.mode === "url" ? "ioc_feed" : "ioc_imported"),
);
const severityOptions = computed(() =>
  INTEL_SEVERITIES.map((s) => ({ label: t(`siem.severity.${s}`), value: s })),
);

/** Replacing drops every row, the schema and settings, so ask whenever the list exists on the server. */
async function replaceConfirmed(org: string, table: string, known: boolean) {
  if (!known && !(await threatIntel.tableExists(org, table))) return true;
  return confirm({
    title: t("siem.intel.form.replaceTitle"),
    message: t("siem.intel.form.replaceMessage", { table }),
    confirmLabel: t("siem.intel.form.replaceConfirm"),
  });
}

function refuseUnready() {
  if (props.ready) return false;
  toast({ variant: "error", message: t("siem.intel.listsNotLoaded") });
  return true;
}

async function onSubmit(value: IntelImportForm) {
  const org: string = store.state.selectedOrganization?.identifier ?? "";
  if (!canAuthor.value || !org || refuseUnready()) return;
  const table = intelTableName(value.list);
  const existing = props.tables.find((tb) => tb.name === table);
  // An append needs the list's columns, current indicators and feed status, all confirmed.
  if (value.append && props.unwritableTables.includes(table)) {
    toast({ variant: "error", message: t("siem.intel.form.notVerified", { table }) });
    return;
  }
  try {
    if (props.mode === "url") {
      if (!value.append && !(await replaceConfirmed(org, table, !!existing))) return;
      if (stale(org) || refuseUnready()) return;
      // A file-fed list cannot become a feed (and vice versa) — the server refuses.
      await threatIntel.importUrl(org, table, value.url.trim(), value.append);
      toast({ variant: "success", message: t("siem.intel.form.feedQueued", { table }) });
    } else {
      const file = Array.isArray(value.file) ? value.file[0] : value.file;
      if ((file as File).size > MAX_IMPORT_BYTES) {
        toast({
          variant: "error",
          message: t("siem.intel.form.fileTooLarge", { max: MAX_IMPORT_BYTES / 1024 / 1024 }),
        });
        return;
      }
      const already = new Set(value.append ? (props.existingKeys[table] ?? []) : []);
      // Stats lag uploads and the page reads a capped number of rows, so take the larger count.
      const held = value.append ? Math.max(already.size, existing?.docs ?? 0) : 0;
      let checked: ValidateResponse | null = null;
      const parsed = await indicatorsFromCsv(
        await (file as File).text(),
        {
          severity: value.severity,
          source: value.source.trim() || (file as File).name,
          confidence: 50,
        },
        new Date().toISOString(),
        async (values) => {
          checked = (await securityIntel.validate(org, { values, held })).data;
          return checked.values;
        },
      );
      if (parsed.missingColumn) {
        toast({ variant: "error", message: t("siem.intel.form.noIndicatorColumn") });
        return;
      }
      if (!parsed.indicators.length) {
        toast({ variant: "error", message: t("siem.intel.form.noValidRows") });
        return;
      }
      if (existing?.feed) {
        toast({ variant: "error", message: t("siem.intel.form.feedReadOnly", { table }) });
        return;
      }
      // The switch alone decides: `existing` comes from page load and may be stale.
      const fresh = parsed.indicators.filter((i) => !already.has(`${i.type}:${i.indicator}`));
      if (!fresh.length) {
        toast({ variant: "info", message: t("siem.intel.form.allPresent", { table }) });
        emit("update:open", false);
        return;
      }
      const cap = (checked as ValidateResponse | null) ?? {
        room: MAX_LIST_INDICATORS,
        max_indicators: MAX_LIST_INDICATORS,
      };
      if (fresh.length > cap.room) {
        toast({
          variant: "error",
          message: t("siem.intel.form.listFull", {
            table,
            count: held + fresh.length,
            max: cap.max_indicators,
          }),
        });
        return;
      }
      parsed.indicators = fresh;
      if (!value.append && !(await replaceConfirmed(org, table, !!existing))) return;
      if (stale(org) || refuseUnready()) return;
      // A refresh while the file was checked can find the list no longer confirmed.
      if (value.append && props.unwritableTables.includes(table)) {
        toast({ variant: "error", message: t("siem.intel.form.notVerified", { table }) });
        return;
      }
      // An append reports what the server stored; it skips indicators added since the page loaded.
      const { added, duplicates } = value.append
        ? await threatIntel.addIndicators(org, table, fresh)
        : await threatIntel
            .replaceList(org, table, fresh)
            .then(() => ({ added: fresh.length, duplicates: 0 }));
      toast(
        parsed.invalid
          ? {
              variant: "warning",
              message: t(
                "siem.intel.form.importedSkipped",
                { n: added, skipped: parsed.invalid, table },
                parsed.invalid,
              ),
            }
          : !added
            ? { variant: "info", message: t("siem.intel.form.allPresent", { table }) }
            : {
                variant: "success",
                message: duplicates
                  ? t(
                      "siem.intel.form.addedSkippedDupes",
                      { n: added, table, dupes: duplicates },
                      added,
                    )
                  : t("siem.intel.form.added", { n: added, table }, added),
              },
      );
    }
    emit("saved", table);
    emit("update:open", false);
  } catch (e: any) {
    toast({
      variant: "error",
      message: e?.response?.data?.message ?? e?.message ?? t("siem.intel.form.saveFailed"),
    });
  }
}
</script>

<template>
  <ODialog
    :open="shown"
    size="md"
    :title="mode === 'url' ? t('siem.intel.form.feedTitle') : t('siem.intel.form.importTitle')"
    :sub-title="
      mode === 'url' ? t('siem.intel.form.feedSubtitle') : t('siem.intel.form.importSubtitle')
    "
    :form-id="FORM_ID"
    :primary-button-label="
      mode === 'url' ? t('siem.intel.form.feedSubmit') : t('siem.intel.form.importSubmit')
    "
    :secondary-button-label="t('siem.intel.form.cancel')"
    data-test="security-intel-import-dialog"
    @update:open="emit('update:open', $event)"
    @click:secondary="emit('update:open', false)"
  >
    <OForm
      v-if="shown"
      :id="FORM_ID"
      :schema="schema"
      :default-values="defaults"
      class="flex flex-col gap-5"
      @submit="onSubmit"
    >
      <OFormInput
        name="list"
        :label="t('siem.intel.form.list')"
        :help-text="t('siem.intel.form.listHelp')"
        required
        data-test="security-intel-import-list"
      />
      <OFormFile
        v-if="mode === 'file'"
        name="file"
        accept=".csv"
        :label="t('siem.intel.form.file')"
        :help-text="
          t('siem.intel.form.fileHelp', {
            max: MAX_LIST_INDICATORS,
            mb: MAX_IMPORT_BYTES / 1024 / 1024,
          })
        "
        required
        data-test="security-intel-import-file"
      />
      <OFormInput
        v-else
        name="url"
        :label="t('siem.intel.form.url')"
        :placeholder="t('siem.intel.form.urlPlaceholder')"
        :help-text="t('siem.intel.form.urlHelp')"
        required
        data-test="security-intel-import-url"
      />
      <div v-if="mode === 'file'" class="grid grid-cols-2 gap-4">
        <OFormSelect
          name="severity"
          :label="t('siem.intel.form.defaultSeverity')"
          :options="severityOptions"
          data-test="security-intel-import-severity"
        />
        <OFormInput
          name="source"
          :label="t('siem.intel.form.source')"
          :placeholder="t('siem.intel.form.sourcePlaceholder')"
          data-test="security-intel-import-source"
        />
      </div>
      <OFormSwitch
        name="append"
        :label="t('siem.intel.form.append')"
        data-test="security-intel-import-append"
      />
    </OForm>
  </ODialog>
</template>
