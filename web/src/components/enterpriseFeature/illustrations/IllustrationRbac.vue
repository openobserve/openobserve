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
  <div
    role="group"
    :aria-label="t(`${KEY}.label`)"
    class="@container text-start"
    data-test="enterprise-feature-illustration-rbac"
  >
    <div
      class="border-border-default bg-surface-base rounded-default grid grid-cols-1 overflow-hidden border @2xl:grid-cols-[minmax(0,4fr)_minmax(0,8fr)]"
    >
      <div
        class="border-border-default flex min-w-0 flex-col gap-1 border-b p-2 @2xl:border-e @2xl:border-b-0"
      >
        <div class="text-text-secondary px-2 py-1 text-xs font-semibold">
          {{ t(`${KEY}.listTitle`) }}
        </div>
        <div role="group" :aria-label="t(`${KEY}.listTitle`)" class="flex flex-col gap-1">
          <OButton
            v-for="role in ROLES"
            :key="role.id"
            variant="row"
            block
            :aria-pressed="selectedId === role.id"
            class="rounded-default! h-auto! items-start! justify-start! border px-2! py-2! whitespace-normal!"
            :class="selectedId === role.id ? 'border-accent bg-accent/10' : 'border-transparent'"
            :data-test="`enterprise-feature-illustration-role-${role.id}`"
            @click="selectedId = role.id"
          >
            <OIcon name="shield" size="sm" class="text-accent mt-0.5 shrink-0" />
            <span class="flex min-w-0 flex-1 flex-col gap-1 text-start">
              <span class="text-text-heading truncate text-sm leading-tight font-semibold">
                {{ role.id }}
              </span>
              <span class="text-text-secondary flex flex-wrap items-center gap-x-2 text-xs">
                <span>{{ t(`${KEY}.users`, { count: role.users }) }}</span>
                <span>{{ t(`${KEY}.serviceAccounts`, { count: role.serviceAccounts }) }}</span>
              </span>
            </span>
          </OButton>
        </div>
      </div>

      <div
        class="flex min-h-72 min-w-0 flex-col gap-3 p-3"
        aria-live="polite"
        data-test="enterprise-feature-illustration-detail"
      >
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="text-text-heading me-auto text-sm font-semibold">{{ selectedId }}</h3>
          <OTag
            v-if="added"
            variant="success-soft"
            :label="t(`${KEY}.pendingAdded`, { count: added })"
            size="sm"
            data-test="enterprise-feature-illustration-added"
          />
          <OTag
            v-if="removed"
            variant="error-soft"
            :label="t(`${KEY}.pendingRemoved`, { count: removed })"
            size="sm"
            data-test="enterprise-feature-illustration-removed"
          />
          <span
            class="text-text-heading text-xs font-semibold"
            data-test="enterprise-feature-illustration-count"
          >
            {{ t(`${KEY}.permissionCount`, granted.length) }}
          </span>
          <OToggleGroup
            v-model="view"
            :aria-label="t(`${KEY}.viewLabel`)"
            data-test="enterprise-feature-illustration-view"
          >
            <OToggleGroupItem
              v-for="mode in VIEWS"
              :key="mode"
              :value="mode"
              size="sm"
              :data-test="`enterprise-feature-illustration-view-${mode}`"
            >
              {{ t(`${KEY}.view.${mode}`) }}
            </OToggleGroupItem>
          </OToggleGroup>
        </div>

        <table
          v-if="view === 'table'"
          class="w-full table-fixed text-xs"
          data-test="enterprise-feature-illustration-panel-table"
        >
          <thead>
            <tr class="text-text-secondary bg-surface-subtle">
              <th scope="col" class="rounded-s-default px-2 py-1.5 text-start font-semibold">
                {{ t(`${KEY}.moduleColumn`) }}
              </th>
              <th
                v-for="action in ACTIONS"
                :key="action.id"
                scope="col"
                class="last:rounded-e-default w-14 py-1.5 text-center font-semibold @2xl:w-16"
              >
                {{ t(`${KEY}.action.${action.id}`) }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="mod in MODULES"
              :key="mod.id"
              class="border-border-default border-b last:border-b-0"
            >
              <th scope="row" class="text-text-heading truncate px-2 py-1.5 text-start font-medium">
                {{ t(`${KEY}.module.${mod.id}`) }}
              </th>
              <td v-for="action in ACTIONS" :key="action.id" class="py-1.5 text-center">
                <OCheckbox
                  size="sm"
                  :model-value="has(mod.id, action.id)"
                  :aria-label="
                    t(`${KEY}.cellLabel`, {
                      module: t(`${KEY}.module.${mod.id}`),
                      action: t(`${KEY}.action.${action.id}`),
                    })
                  "
                  :data-test="`enterprise-feature-illustration-perm-${mod.id}-${action.id}`"
                  @update:model-value="toggle(mod.id, action.id)"
                />
              </td>
            </tr>
          </tbody>
        </table>

        <div v-else role="group" :aria-label="t(`${KEY}.jsonLabel`)" class="flex flex-col gap-1">
          <pre
            class="bg-surface-subtle border-border-default rounded-default text-text-body overflow-hidden border p-3 font-mono text-xs"
            data-test="enterprise-feature-illustration-panel-json"
            >{{ json }}</pre>
          <p
            v-if="hiddenCount"
            class="text-text-secondary ps-1 text-xs"
            data-test="enterprise-feature-illustration-panel-json-more"
          >
            {{ t(`${KEY}.jsonMore`, { count: hiddenCount }) }}
          </p>
        </div>
      </div>
    </div>

    <p class="text-text-secondary mt-2 ps-1 text-xs">
      {{ t(`${KEY}.hintLine`) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import { useI18nTyped } from "@/types/i18n";

type RoleId = "sre_oncall" | "dashboard_editor" | "read_only";
type ModuleId = "stream" | "function" | "dfolder" | "destination" | "alert";
type ActionId = "all" | "list" | "get" | "create" | "update" | "delete";
type View = "table" | "json";
type Grant = `${ModuleId}:${ActionId}`;

interface RoleData {
  id: RoleId;
  users: number;
  serviceAccounts: number;
  grants: readonly Grant[];
}

const KEY = "enterpriseFeature.lockedPage.illustration.rbac";
const VIEWS: readonly View[] = ["table", "json"];
const ORG = "default";
const JSON_ROWS = 6;

const MODULES: readonly { id: ModuleId }[] = [
  { id: "stream" },
  { id: "function" },
  { id: "dfolder" },
  { id: "destination" },
  { id: "alert" },
];

const ACTIONS: readonly { id: ActionId; permission: string }[] = [
  { id: "all", permission: "AllowAll" },
  { id: "list", permission: "AllowList" },
  { id: "get", permission: "AllowGet" },
  { id: "create", permission: "AllowPost" },
  { id: "update", permission: "AllowPut" },
  { id: "delete", permission: "AllowDelete" },
];

const ROLES: readonly RoleData[] = [
  {
    id: "sre_oncall",
    users: 6,
    serviceAccounts: 1,
    grants: [
      "stream:list",
      "stream:get",
      "function:list",
      "alert:list",
      "alert:get",
      "alert:create",
      "alert:update",
    ],
  },
  {
    id: "dashboard_editor",
    users: 12,
    serviceAccounts: 0,
    grants: ["stream:list", "stream:get", "dfolder:all"],
  },
  {
    id: "read_only",
    users: 24,
    serviceAccounts: 3,
    grants: [
      "stream:list",
      "stream:get",
      "function:list",
      "function:get",
      "dfolder:list",
      "dfolder:get",
      "destination:list",
      "destination:get",
      "alert:list",
      "alert:get",
    ],
  },
];

const { t } = useI18nTyped();

const selectedId = ref<RoleId>("sre_oncall");
const view = ref<View>("table");
const edited = ref<Partial<Record<RoleId, Grant[]>>>({});

const saved = computed(() => ROLES.find((r) => r.id === selectedId.value)!.grants);
const current = computed<readonly Grant[]>(() => edited.value[selectedId.value] ?? saved.value);

const granted = computed(() =>
  MODULES.flatMap((mod) =>
    ACTIONS.filter((action) => has(mod.id, action.id)).map((action) => ({ mod, action })),
  ),
);

const added = computed(() => current.value.filter((g) => !saved.value.includes(g)).length);
const removed = computed(() => saved.value.filter((g) => !current.value.includes(g)).length);

const hiddenCount = computed(() => Math.max(0, granted.value.length - JSON_ROWS));

const json = computed(() => {
  if (!granted.value.length) return "[]";
  const rows = granted.value
    .slice(0, JSON_ROWS)
    .map(
      ({ mod, action }) =>
        `  { "object": "${mod.id}:_all_${ORG}", "permission": "${action.permission}" }`,
    );
  return `[\n${rows.join(",\n")}\n]`;
});

function has(module: ModuleId, action: ActionId) {
  return current.value.includes(`${module}:${action}`);
}

function toggle(module: ModuleId, action: ActionId) {
  const grant: Grant = `${module}:${action}`;
  edited.value = {
    ...edited.value,
    [selectedId.value]: has(module, action)
      ? current.value.filter((g) => g !== grant)
      : [...current.value, grant],
  };
}
</script>
