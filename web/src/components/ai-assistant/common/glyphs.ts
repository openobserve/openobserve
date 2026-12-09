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

import type { AgentId, ChipKind } from "@/composables/assistant";
import type { IconName } from "@/lib/core/Icon/OIcon.types";

/** The assistant's glyphs; assistant code names icons only through this map (`90` §4.1). */
export const assistantGlyph = {
  assistant: "assistant-spark",
  agentGeneral: "assistant-spark",
  agentInvestigator: "target",
  agentQueryBuilder: "auto-fix-high",
  handoff: "arrow-forward",
  explain: "assistant-spark",
  troubleshoot: "build",
  addToChat: "add-comment",
  helper: "auto-fix-high",
  locked: "lock",
  working: "progress-activity",
  waiting: "pause",
  stopped: "stop-circle",
  failed: "error-outline",
  done: "check",
  elsewhere: "tab",
  notSaved: "cloud-off",
  withheld: "visibility-off",
  interrupted: "remove-circle-outline",
  expired: "schedule",
  restored: "swap-horiz",
  refused: "info-outline",
  fullPage: "fullscreen",
  goTo: "arrow-forward",
  back: "arrow-back",
  close: "close",
  history: "history",
  newChat: "add",
  share: "share",
  shared: "link",
  more: "more-vert",
  moreHoriz: "more-horiz",
  search: "search",
  sidePanel: "dock-to-right",
  minimise: "remove",
  grip: "drag-indicator",
  pin: "push-pin",
  pinned: "push-pin-filled",
  unpin: "unpin",
  remove: "delete-outline",
  download: "file-download",
  info: "info-outline",
  addContext: "add",
  mention: "library-add",
  dictate: "mic",
  dictateOff: "mic-off",
  send: "arrow-upward",
  stop: "stop",
  jumpToLatest: "arrow-downward",
  notReadHelp: "help-outline",
  addBack: "add",
  undo: "undo",
  openSource: "open-in-new",
  expand: "expand-more",
  collapse: "expand-less",
  chipTime: "schedule",
  chipStream: "storage",
  chipQuery: "code",
  chipPanel: "dashboard",
  chipAlert: "notifications",
  chipPipeline: "account-tree",
  chipIncident: "warning",
  chipLogRow: "list",
  chipCell: "table-chart",
  chipField: "label",
  chipSpan: "timeline",
  chipQueryError: "error-outline",
  chipImage: "image",
  chipReport: "description",
  chipPastedText: "content-paste",
  previous: "chevron-left",
  next: "chevron-right",
  edit: "edit",
  copy: "content-copy",
  copied: "check",
  regenerate: "refresh",
  markdown: "code",
  codingAgent: "code",
  newTab: "open-in-new",
  run: "play-arrow",
  helpful: "thumb-up-off-alt",
  helpfulOn: "thumb-up-filled",
  notHelpful: "thumb-down-off-alt",
  notHelpfulOn: "thumb-down-filled",
  verified: "task-alt",
  inferred: "lightbulb-outline",
  link: "call-made",
  warning: "warning",
  fork: "fork-right",
  filter: "filter-list",
  floatingWindow: "picture-in-picture",
  pause: "pause",
  shareLink: "link",
  branch: "git-branch",
  // The one Investigator glyph (target ring); Investigate buttons use `scan`, never the agent's mark.
  investigator: "target",
  scan: "center-focus-weak",
  thread: "chat",
  checkShield: "verified-user",
  queue: "schedule",
  queueList: "list",
  chart: "show-chart",
} as const satisfies Record<string, IconName>;

/** The glyph of each chip kind (`40` §2.1); the chip passes it to `OTag` as `icon`. */
export const chipGlyph = {
  time: assistantGlyph.chipTime,
  stream: assistantGlyph.chipStream,
  query: assistantGlyph.chipQuery,
  panel: assistantGlyph.chipPanel,
  alert: assistantGlyph.chipAlert,
  pipeline_node: assistantGlyph.chipPipeline,
  incident: assistantGlyph.chipIncident,
  log_row: assistantGlyph.chipLogRow,
  cell: assistantGlyph.chipCell,
  field: assistantGlyph.chipField,
  span: assistantGlyph.chipSpan,
  query_error: assistantGlyph.chipQueryError,
  image: assistantGlyph.chipImage,
  report: assistantGlyph.chipReport,
  pasted_text: assistantGlyph.chipPastedText,
} as const satisfies Record<ChipKind, IconName>;

/** Agents differ by glyph and name, never colour (D2 decision 8). */
export const agentGlyph = {
  "o2-ai": assistantGlyph.agentGeneral,
  sre: assistantGlyph.agentInvestigator,
  "generate-query": assistantGlyph.agentQueryBuilder,
} as const satisfies Record<AgentId, IconName>;

export type AssistantGlyph = keyof typeof assistantGlyph;
