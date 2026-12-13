import { definePageView } from "@keymaster/contracts";

export const views = {
  aiSessionActions: definePageView("ai-session-actions", { kind: "frame", slot: "ai-session-actions" }),
  aiSessionList: definePageView("ai-session-list", { kind: "frame", slot: "ai-session-list" }),
  aiConversations: definePageView("ai-conversations", { kind: "frame", slot: "ai-conversations" }),
  aiSettings: definePageView("ai.settings", { kind: "page", path: "/settings/ai", settingsPlacement: "embedded" }),
  aiOnboarding: definePageView("ai.onboarding", { kind: "frame", slot: "ai-onboarding" }),
} as const;
