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

<!-- Where an analysis comes from: the case that opened this incident, then the cases linked to it. -->
<template>
  <RcaFromCaseBanner
    v-if="fromCase"
    :org-id="orgId"
    :from-case="fromCase"
    @retry="$emit('retry-case')"
  />
  <RcaFromCaseBanner
    v-for="linked in linkedCases"
    :key="linked.id"
    :org-id="orgId"
    :from-case="linked"
    linked
  />
</template>

<script setup lang="ts">
import RcaFromCaseBanner from "./RcaFromCaseBanner.vue";
import type { RcaFromCase } from "./rcaLight";

defineProps<{ orgId: string; fromCase: RcaFromCase | null; linkedCases: RcaFromCase[] }>();

defineEmits<{ "retry-case": [] }>();
</script>
