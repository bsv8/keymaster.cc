import { definePageView } from "@keymaster/contracts";

export const views = {
  connectLauncher: definePageView("connect.launcher", { kind: "page", path: "/apps" }),
  connectDetail: definePageView("connect.detail", { kind: "page", path: "/app/:appId" }),
  connectHome: definePageView("connect.home", { kind: "home", slot: "main" }),
  connectApplicationDisplay: definePageView("connect.application-display", { kind: "page", path: "/settings/application-display" }),
  connectDomainServices: definePageView("connect.domain-services", { kind: "page", path: "/settings/domain" }),
  connectMaskStatus: definePageView("connect.mask-status", { kind: "frame", slot: "screen-mask-status" }),
  connectApplicationControls: definePageView("connect.application-controls", { kind: "header", slot: "topbar-end" }),
} as const;
