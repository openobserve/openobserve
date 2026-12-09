/**
 * Static content for the assistant home-tab welcome screen.
 */

import type { AgentId } from "@/composables/assistant";
import type { I18nKey } from "@/types/i18n";

type HomeTextId = "query" | "incident" | "dashboard" | "alert";
export type HomeCardId = HomeTextId | "starter";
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

const homeText = (id: HomeTextId) => ({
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

/** Leads Home's cards in place of Investigate issues while starter packs are offered. */
export const STARTER_PACK_CARD: CapabilityCard = {
  id: "starter",
  title: "aiAssistant.capabilities.starter.title",
  description: "aiAssistant.capabilities.starter.description",
  prompt: "starterPacks.offer.question",
  icon: "package-2",
  iconColorClass: "text-accent",
  iconBgClass: "bg-accent/10",
};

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

export interface PromptSuggestion {
  /** i18n key — under aiAssistant.suggestions.<id>, unless `key` names another */
  id: string;
  key?: I18nKey;
  /** OIcon name */
  icon: string;
  /** Names the org's first own log stream as `{stream}`; hidden when the org has none. */
  logStream?: boolean;
}

export const PROMPT_SUGGESTIONS: PromptSuggestion[] = [
  { id: "vrlParseJson", icon: "code" },
  { id: "regexRedact", icon: "code" },
  {
    id: "mapStreamSchema",
    key: "assistant.welcome.starter.mapStreamSchema",
    icon: "data-object",
    logStream: true,
  },
  { id: "promqlCpu", icon: "trending-up" },
  { id: "otherToolToO2", key: "assistant.welcome.starter.otherToolToO2", icon: "swap-horiz" },
  { id: "lastAlertFired", icon: "history" },
];
