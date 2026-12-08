<template><VersionCompareDrawer v-if="drawer.isOpen.value" /></template>
<script setup lang="ts">
import { defineAsyncComponent } from "vue";
import { useVersionCompareDrawer } from "@/enterprise/composables/useVersionCompareDrawer";
// The drawer pulls in the chart stack; the host is always mounted, so load it only when it opens.
const VersionCompareDrawer = defineAsyncComponent(() => import("./VersionCompareDrawer.vue"));
const drawer = useVersionCompareDrawer();
</script>
