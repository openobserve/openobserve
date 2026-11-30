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
  <component :is="detail" :key="detailKey" />
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useRoute } from "vue-router";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query/useOrgId";

const store = useStore();
const route = useRoute();
const org = useOrgId();
const v2 = store.state.zoConfig?.incidents_v2_enabled === true;
const detail = v2
  ? defineAsyncComponent(() => import("./IncidentPage.vue"))
  : defineAsyncComponent(() => import("@/components/alerts/IncidentDetailDrawer.vue"));
const detailKey = computed(() => (v2 ? JSON.stringify([org.value, route.params.id]) : undefined));
</script>
