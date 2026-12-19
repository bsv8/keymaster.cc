import { defineCapability } from "webloom-framework";

export interface PageMessageSender {
  show(title: string, body?: string): void;
}

export const PAGE_MESSAGE_CAPABILITY = defineCapability<PageMessageSender>({
  kind: "local",
  id: "page.message",
  version: "1",
});
