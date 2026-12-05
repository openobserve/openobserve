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

import { z } from "zod";
import type { Memory } from "@/services/ai_memory";

// Server cap ranges in KiB (src/config/src/meta/ai/memory.rs); user_max_kib uses the user range.
const CAP_RANGE_KIB: Record<string, [number, number]> = {
  org: [16, 256],
  toolset: [4, 256],
  user: [2, 16],
};

export const makeAiMemorySchema = (
  t: (_k: string, _p?: Record<string, unknown>) => string,
  scope: () => string,
) => {
  // A number input emits a string; empty means "leave the limit as it is".
  const kib = z
    .any()
    .refine((v) => v === "" || Number.isFinite(Number(v)), t("aiMemory.sizeInvalid"));
  const checkCap = (
    ctx: z.RefinementCtx,
    field: string,
    value: string,
    range?: [number, number],
  ) => {
    if (value === "" || !range || !Number.isFinite(Number(value))) return;
    const bytes = Math.round(Number(value) * 1024);
    if (bytes >= range[0] * 1024 && bytes <= range[1] * 1024) return;
    const message = t("aiMemory.sizeOutOfRange", { min: range[0], max: range[1] });
    ctx.addIssue({ code: "custom", path: [field], message });
  };
  return z
    .object({
      content: z.string(),
      agent_memory_writes: z.enum(["inherit", "review", "auto", "off"]),
      user_writes: z.boolean(),
      max_kib: kib,
      user_max_kib: kib,
    })
    .superRefine((v, ctx) => {
      // A user memory's caps are set on the org row, so its form has no limit fields.
      if (scope() === "user") return;
      checkCap(ctx, "max_kib", v.max_kib, CAP_RANGE_KIB[scope()]);
      if (scope() === "org") checkCap(ctx, "user_max_kib", v.user_max_kib, CAP_RANGE_KIB.user);
    });
};

export type AiMemoryForm = z.infer<ReturnType<typeof makeAiMemorySchema>>;

export const aiMemoryDefaults = (m?: Memory | null): AiMemoryForm => ({
  content: m?.content ?? "",
  agent_memory_writes: ["review", "auto", "off"].includes(m?.agent_memory_writes ?? "")
    ? (m!.agent_memory_writes as AiMemoryForm["agent_memory_writes"])
    : "inherit",
  user_writes: m ? m.agent_memory_writes_effective !== "off" : true,
  max_kib: m?.max_bytes ? String(Math.round(m.max_bytes / 1024)) : "",
  // Empty leaves the limit as is.
  user_max_kib: m?.user_max_bytes ? String(Math.round(m.user_max_bytes / 1024)) : "",
});
