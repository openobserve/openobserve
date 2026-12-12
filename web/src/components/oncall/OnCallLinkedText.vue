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

<!-- Alert prose with its links and inline code, rendered as elements rather than v-html; links wrap, so they cannot be OButton. -->
<template>
  <template v-for="(token, i) in tokens" :key="i"
    ><a
      v-if="token.kind === 'url'"
      class="text-text-link break-all underline underline-offset-2 hover:opacity-80"
      :href="token.text"
      target="_blank"
      rel="noopener noreferrer"
      >{{ raw(token.text) }}</a
    ><code
      v-else-if="token.kind === 'code'"
      class="bg-surface-subtle rounded-default px-1 font-mono text-xs"
      >{{ raw(token.text) }}</code
    ><template v-else>{{ raw(token.text) }}</template></template
  >
</template>

<script setup lang="ts">
import { raw } from "@/types/i18n";
import type { DescriptionToken } from "@/utils/oncallOverview";

defineProps<{ tokens: DescriptionToken[] }>();
</script>
