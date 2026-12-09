/**
 * Static content for the assistant home-tab welcome screen.
 */

import type { AgentId } from "@/composables/assistant";
import type { I18nKey } from "@/types/i18n";

export type HomeCardId = "query" | "incident" | "dashboard" | "alert";
type InvestigateCardId = "whyAlertFired" | "investigateIncident" | "errorSpike" | "slowService";

export interface CapabilityCard {
  id: string;
  title: I18nKey;
  description: I18nKey;
  prompt: I18nKey;
  /** OIcon registry name */
  icon: string;
  /** Tailwind text color class for the icon (token-based) */
  iconColorClass: string;
  /** Tailwind tinted background class for the icon chip */
  iconBgClass: string;
  /** The agent the card's prompt is for; the box picks it with the prompt. */
  agent?: AgentId;
}

const homeText = (id: HomeCardId) => ({
  id,
  title: `aiAssistant.capabilities.${id}.title` as const,
  description: `aiAssistant.capabilities.${id}.description` as const,
  prompt: `aiAssistant.capabilities.${id}.prompt` as const,
});

const investigateText = (id: InvestigateCardId) => ({
  id,
  title: `autoInvestigate.cards.${id}.title` as const,
  description: `autoInvestigate.cards.${id}.description` as const,
  prompt: `autoInvestigate.cards.${id}.prompt` as const,
});

export const CAPABILITY_CARDS: CapabilityCard[] = [
  {
    ...homeText("query"),
    icon: "edit",
    iconColorClass: "text-ai-accent",
    iconBgClass: "bg-ai-accent/10",
  },
  {
    ...homeText("incident"),
    agent: "sre",
    icon: "warning",
    iconColorClass: "text-status-warning-text",
    iconBgClass: "bg-status-warning-bg",
  },
  {
    ...homeText("dashboard"),
    icon: "dashboard",
    iconColorClass: "text-status-success-text",
    iconBgClass: "bg-status-success-bg",
  },
  {
    ...homeText("alert"),
    icon: "notifications",
    iconColorClass: "text-status-error-text",
    iconBgClass: "bg-status-error-bg",
  },
];

/** The investigate page's starters, in place of Home's. */
export const INVESTIGATE_CARDS: CapabilityCard[] = [
  {
    ...investigateText("whyAlertFired"),
    icon: "notifications-active",
    iconColorClass: "text-status-error-text",
    iconBgClass: "bg-status-error-bg",
  },
  {
    ...investigateText("investigateIncident"),
    icon: "warning",
    iconColorClass: "text-status-warning-text",
    iconBgClass: "bg-status-warning-bg",
  },
  {
    ...investigateText("errorSpike"),
    icon: "trending-up",
    iconColorClass: "text-ai-accent",
    iconBgClass: "bg-ai-accent/10",
  },
  {
    ...investigateText("slowService"),
    icon: "speed",
    iconColorClass: "text-status-success-text",
    iconBgClass: "bg-status-success-bg",
  },
];
