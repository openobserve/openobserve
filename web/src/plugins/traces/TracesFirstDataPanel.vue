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
  <FirstDataPanel
    v-slot="{ layout, statusLine }"
    signal="traces"
    variant="full"
    status-in-slot
    @detected="emit('detected', $event)"
  >
    <TracesNoDataState
      :alternatives-only="layout === 'panel'"
      data-test="traces-no-streams-in-org-text"
    >
      <template v-if="layout === 'status'" #status>
        <component :is="statusLine" />
      </template>
    </TracesNoDataState>
  </FirstDataPanel>
</template>

<script setup lang="ts">
import FirstDataPanel from "@/components/ingestion/FirstDataPanel.vue";
import TracesNoDataState from "@/plugins/traces/TracesNoDataState.vue";
import type { FirstEventResult } from "@/composables/firstEvent/useFirstEventWatch";

const emit = defineEmits<{ detected: [result: FirstEventResult] }>();
</script>
