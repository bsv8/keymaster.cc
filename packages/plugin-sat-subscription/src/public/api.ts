import { defineApi } from "webloom-framework";
import type { ConnectChannelRuntime } from "@keymaster/contracts";

export type { ConnectChannelRuntime, ConnectChannelCaller, ChannelMessageReceivedEvent } from "@keymaster/contracts";

/** 只接受 Connect 已验证的会话。普通插件继续使用 ChannelRuntimeFactory。 */
export const CONNECT_CHANNEL = defineApi<ConnectChannelRuntime>({
  id: "sat-subscription.connect-channel",
  version: "1",
  methods: {
    publish: { allow: ["protocol"] },
    subscriptionSet: { allow: ["protocol"] },
    release: { allow: ["protocol"] },
    subscribe: { allow: ["protocol"] },
  },
});
