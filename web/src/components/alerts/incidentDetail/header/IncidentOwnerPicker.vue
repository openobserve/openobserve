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
  <ODropdown v-model:open="open" align="end">
    <template #trigger>
      <OButton
        variant="outline"
        size="sm"
        icon-left="person"
        icon-right="expand-more"
        :disabled="updating"
        :aria-label="triggerLabel"
        data-test="incident-owner-btn"
      >
        <span class="inline-block max-w-32 truncate align-bottom">{{ shortLabel }}</span>
        <OTooltip :content="ownerTooltip" />
      </OButton>
    </template>
    <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- only moves focus between the menu items inside, which are the keyboard targets -->
    <div
      class="flex w-72 max-w-[calc(100vw-1.5rem)] flex-col"
      data-test="incident-owner-menu"
      @keydown="onKeydown"
    >
      <ODropdownGroup :label="t('alerts.owner')">
        <ODropdownItem
          v-if="me"
          role="menuitemradio"
          :aria-checked="owner === me"
          data-test="incident-owner-me"
          @select="choose(me)"
        >
          <span class="text-accent font-medium">{{
            t("alerts.incidents.v8.header.assignToMe")
          }}</span>
          <template #icon-right>
            <OIcon v-if="owner === me" name="check" size="sm" class="text-accent ms-auto" />
          </template>
        </ODropdownItem>

        <div v-if="people.length > SEARCH_FROM" class="p-1.5">
          <OSearchInput
            v-model="search"
            :placeholder="t('alerts.incidents.v8.header.searchPeople')"
            data-test="incident-owner-search"
          />
        </div>
        <div v-if="shown.length" ref="list" class="max-h-70 overflow-y-auto">
          <ODropdownItem
            v-for="person in shown"
            :key="person.email"
            role="menuitemradio"
            :aria-checked="owner === person.email"
            :text-value="person.name || person.email"
            :data-test="`incident-owner-person-${person.email}`"
            @select="choose(person.email)"
          >
            <span class="flex min-w-0 flex-1 flex-col">
              <OTruncatedText>{{ person.name || person.email }}</OTruncatedText>
              <OTruncatedText v-if="person.name" class="text-text-secondary text-xs">{{
                person.email
              }}</OTruncatedText>
            </span>
            <template #icon-right>
              <OIcon
                v-if="owner === person.email"
                name="check"
                size="sm"
                class="text-accent ms-auto shrink-0"
              />
            </template>
          </ODropdownItem>
        </div>
        <div v-if="users.isPending.value" class="flex flex-col gap-2 px-3 py-2">
          <OSkeleton v-for="row in 3" :key="row" class="h-4 w-full" />
        </div>
        <!-- An item and not a button: the menu's keys reach only its items. -->
        <ODropdownItem
          v-else-if="loadFailed"
          icon-left="refresh"
          :description="t('alerts.incidents.v8.header.peopleFailed')"
          :disabled="users.isFetching.value"
          data-test="incident-owner-retry"
          @select="retry"
          >{{ t("common.retry") }}</ODropdownItem
        >
        <p
          v-else-if="note"
          class="text-text-secondary m-0 px-3 py-2 text-xs"
          data-test="incident-owner-people-note"
        >
          {{ note }}
        </p>
      </ODropdownGroup>

      <template v-if="owner">
        <ODropdownSeparator />
        <ODropdownItem data-test="incident-owner-remove" @select="$emit('owner', '')">
          {{ t("alerts.incidents.v8.header.removeOwner") }}
        </ODropdownItem>
      </template>
      <ODropdownSeparator />
      <p class="text-text-secondary m-0 px-3 py-1.5 text-xs" data-test="incident-owner-note">
        {{ t("alerts.incidents.v8.header.ownerNote") }}
      </p>
    </div>
  </ODropdown>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownGroup from "@/lib/overlay/Dropdown/ODropdownGroup.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { orgUsersQuery } from "@/services/users.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { usePersonName } from "../composables/usePersonName";
import { findPeople, orgPeople } from "./ownerPeople";

/** Fewer people than this are read faster than searched. */
const SEARCH_FROM = 7;
const MAX_SHOWN = 50;

const props = defineProps<{
  orgId: string;
  /** The owner's email; empty when nobody owns the incident. */
  owner: string;
  updating: boolean;
}>();

const emit = defineEmits<{
  /** An empty email removes the owner. */
  owner: [email: string];
}>();

const { t } = useI18nTyped();
const store = useStore();
const me = computed<string>(() => store.state.userInfo?.email ?? "");
const personName = usePersonName();
const { isMobile } = useBreakpoint();

const open = ref(false);
const search = ref("");
watch(open, () => (search.value = ""));

const users = useQuery(() =>
  Object.assign(orgUsersQuery(props.orgId), { enabled: open.value && !!props.orgId }),
);
const loadFailed = computed(() => users.isError.value && !users.data.value);
const people = computed(() => orgPeople(users.data.value ?? [], me.value));
const matches = computed(() => findPeople(people.value, search.value));
const shown = computed(() => matches.value.slice(0, MAX_SHOWN));
const note = computed(() => {
  if (!people.value.length) return t("alerts.incidents.v8.header.peopleOnlyYou");
  if (!matches.value.length) return t("common.noMatches");
  const count = matches.value.length - shown.value.length;
  return count ? t("alerts.incidents.v8.header.peopleMore", { count }, count) : null;
});

const triggerLabel = computed(() => {
  if (!props.owner) return t("alerts.incidents.v8.header.noOwner");
  return t("alerts.incidents.v8.header.ownerIs", { owner: personName(props.owner) });
});
/** A phone has no room for the word "Owner" beside the other buttons. */
const shortLabel = computed(() =>
  props.owner && isMobile.value ? personName(props.owner) : triggerLabel.value,
);
const ownerTooltip = computed(() =>
  props.owner && props.owner !== me.value
    ? raw(`${t("alerts.incidents.v8.header.changeOwner")} · ${props.owner}`)
    : t("alerts.incidents.v8.header.changeOwner"),
);

const choose = (email: string) => {
  if (email !== props.owner) emit("owner", email);
};

const retry = (event: Event) => {
  // Keeps the menu open for the answer.
  event.preventDefault();
  void users.refetch();
};

const list = ref<HTMLElement | null>(null);

/** Tab never leaves a menu's items, so typing moves to the search box and Down leaves it. */
const onKeydown = (event: KeyboardEvent) => {
  if (event.target instanceof HTMLInputElement) {
    if (event.key === "Escape") return;
    event.stopPropagation();
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    list.value?.querySelector<HTMLElement>('[role="menuitemradio"]')?.focus();
    return;
  }
  const typed = event.key.length === 1 && event.key !== " ";
  if (!typed || event.ctrlKey || event.metaKey || event.altKey) return;
  const menu = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  const field = menu?.querySelector("input");
  if (!field) return;
  event.stopPropagation();
  field.focus();
};
</script>
