import { definePageView } from "@keymaster/contracts";

export const views = {
  pageShell: definePageView("page.shell", { kind: "frame", slot: "unlocked-shell" }),
  homeOverview: definePageView("home.overview", { kind: "page", path: "/" }),
  settingsAppearancePage: definePageView("settings.appearance.page", { kind: "page", path: "/settings/appearance", settingsPlacement: "embedded" }),
  settingsSystemStatusPage: definePageView("settings.system-status.page", { kind: "page", path: "/settings/system-status", settingsPlacement: "embedded" }),
  settingsBsvChain: definePageView("settings.bsv-chain", { kind: "page", path: "/settings/bsv-chain", settingsPlacement: "embedded" }),
  settingsPluginsPage: definePageView("settings.plugins.page", { kind: "page", path: "/settings/plugins" }),
  settingsDebugPage: definePageView("settings.debug.page", { kind: "page", path: "/settings/debug" }),
} as const;
