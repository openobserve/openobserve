import { getCurrentInstance, onMounted, onUnmounted } from "vue";

import { contextRegistry } from "./registry";
import type { ActiveFolder } from "./types";

export function activeFolderOf(type: ActiveFolder["type"], id: unknown): ActiveFolder | undefined {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(id) || id.startsWith("__"))
    return undefined;
  return { type, id };
}

export function useActiveFolderContext(type: ActiveFolder["type"], readFolderId: () => unknown) {
  const key = `activeFolder:${getCurrentInstance()?.uid}`;
  onMounted(() => {
    contextRegistry.push(key, {
      async getContext() {
        const activeFolder = activeFolderOf(type, readFolderId());
        const base = await contextRegistry.getContextBelow(key);
        return { currentPage: "", ...base, activeFolder };
      },
    });
  });
  onUnmounted(() => contextRegistry.pop(key));
}
