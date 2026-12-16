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
  <O2AIContextAddBtn :label="label" @send-to-ai-chat="add" />
</template>

<script setup lang="ts">
import O2AIContextAddBtn from "@/components/common/O2AIContextAddBtn.vue";
import type { I18nText } from "@/types/i18n";
import { addDoorToChat, useToolbarInvoker, type ChatDoor } from "@/plugins/logs/logsDoors";

const props = defineProps<{ door: () => ChatDoor; label: I18nText; userOrgKey?: string | null }>();
const emit = defineEmits<{ addToChat: [] }>();

const toolbarCell = useToolbarInvoker();

// Emitted after the add, which reads the focused control first; the host may then close its toolbar.
function add() {
  void addDoorToChat(props.door(), props.userOrgKey, toolbarCell());
  emit("addToChat");
}
</script>
