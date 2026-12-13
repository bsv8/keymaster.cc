import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";

export const resourcePorts = {
  settings: definePort<C.SatSubscriptionSettingsSnapshot>("sat-subscription.settings", "订阅设置"),
} as const;
