import { z } from "zod";
import type { TranslateFn } from "@/types/i18n";

export const stakeholderAudiences = ["team", "leadership"] as const;

export const stakeholderUpdateSchema = (t: TranslateFn) =>
  z.object({
    audience: z.enum(stakeholderAudiences),
    text: z
      .string()
      .trim()
      .min(1, t("alerts.incidents.stakeholder.messageRequired"))
      .max(4_000, t("alerts.incidents.stakeholder.messageTooLong")),
    also_status_page: z.boolean(),
  });

export type StakeholderUpdateValues = z.infer<ReturnType<typeof stakeholderUpdateSchema>>;

export const stakeholderUpdateDefaults: StakeholderUpdateValues = {
  audience: "team",
  text: "",
  also_status_page: true,
};
