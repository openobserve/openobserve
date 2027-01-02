// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

const ENTRY = "/src/main.ts";
const FRAME = "/src/layouts/MainLayout.vue";
/**
 * Pages that load without the frame, each with its lazy parts; what they share with it stays in files of its own, so
 * they never download the rest. A lazy part counts as its page: apart, each one doubles the number of files.
 */
export const OUTSIDE = [
  ["/src/views/Login.vue"],
  ["/src/views/SharedChatView.vue", "/src/components/starterPacks/StarterPackTurnRows.vue"],
  [
    "/src/views/Dashboards/PublicDashboard.vue",
    "/src/components/dashboards/panels/LogsPanelRenderer.vue",
    "/src/components/dashboards/panels/AlertListPanelRenderer.vue",
  ],
  // Small one-off pages: one group for all of them, since a group each would only add files.
  [
    "/src/views/CloseTabView.vue",
    "/src/views/SlackOAuthCallback.vue",
    "/src/views/SlackLink.vue",
    "/src/views/SlackLinkCallback.vue",
    "/src/views/SlackConnectCallback.vue",
    "/src/views/AiToolsetOAuthCallback.vue",
    "/src/views/McpOAuthConsent.vue",
    "/src/views/McpOAuthError.vue",
    "/src/views/AwsMarketplaceSetup.vue",
    "/src/views/AzureMarketplaceSetup.vue",
  ],
];

type ModuleInfo = { importedIds: readonly string[] } | null;
interface ChunkApi {
  getModuleIds(): Iterable<string>;
  getModuleInfo(id: string): ModuleInfo;
}

/**
 * Groups the app's own modules that every signed-in page loads into a few files: left to Rollup they are about
 * 140, most under 1 KB. A group holds everything its modules import from src/, so groups never import each other
 * in a circle.
 */
export function frameChunks(): (id: string, api: ChunkApi) => string | undefined {
  let names: Map<string, string> | undefined;
  const assign = (api: ChunkApi) => {
    const ids = [...api.getModuleIds()];
    const closure = (page: string) => {
      const root = ids.find((id) => id.endsWith(page));
      if (!root) throw new Error(`frame-chunks: no module ${page}`);
      const seen = new Set([root]);
      for (const id of seen)
        for (const next of api.getModuleInfo(id)?.importedIds ?? []) seen.add(next);
      return seen;
    };
    const entry = closure(ENTRY);
    const outside = OUTSIDE.map((parts) => parts.map(closure));
    const out = new Map<string, string>();
    for (const id of closure(FRAME)) {
      if (entry.has(id) || id.includes("/node_modules/") || !id.includes("/src/")) continue;
      const users = outside.map((page) => (page.some((part) => part.has(id)) ? 1 : 0)).join("");
      out.set(id, `app-frame-${users}`);
    }
    return out;
  };
  return (id, api) => (names ??= assign(api)).get(id);
}
