import type {
  ChannelMessageReceivedEvent,
  ChannelPublishParams,
  ChannelPublishResult,
  ChannelSubscriptionSetResult,
  ConnectChannelCaller,
  ConnectChannelRuntime,
  CoordinatorChannelOperation,
  ChannelMessageReceivedEventData,
  CoordinatorValueResult,
  ConnectCoordinatorControl,
} from "@keymaster/contracts";

function unwrap<T>(result: CoordinatorValueResult<T>, operation: string): T {
  if (result.status === "ok") return result.value;
  const message = "message" in result
    ? result.message
    : result.status === "blocked"
      ? (typeof result.reason === "string" ? result.reason : result.reason.fallback)
      : result.status;
  throw new Error(`${operation} failed: ${message}`);
}

function ownerOperation(
  caller: ConnectChannelCaller,
  operation: Omit<Extract<CoordinatorChannelOperation, { type: "publish" }>, "ownerPublicKeyHex" | "caller">
): Extract<CoordinatorChannelOperation, { type: "publish" }> {
  return {
    ...operation,
    ownerPublicKeyHex: caller.ownerPublicKeyHex,
    caller: { kind: "connect", bsvNetwork: caller.bsvNetwork, publicKeyHex: caller.publicKeyHex, walletPublicKeyHex: caller.walletPublicKeyHex, origin: caller.origin, authorizationId: caller.authorizationId }
  };
}

/** 为 protocol Service 创建只允许 Connect caller 的 Channel facade。 */
export function createConnectChannelRuntime(
  coordinator: Pick<ConnectCoordinatorControl, "channelOperation"> & {
    subscribePublic(listener: (event: ChannelMessageReceivedEventData) => void): () => void;
    runGeneration(): string;
  }
): ConnectChannelRuntime {
  return {
    publish: async (caller: ConnectChannelCaller, input: ChannelPublishParams): Promise<ChannelPublishResult> => {
      const operation: CoordinatorChannelOperation = ownerOperation(caller, {
        type: "publish",
        channel: input.channel,
        content: input.content,
      });
      return unwrap(await coordinator.channelOperation(operation), "Channel publish") as ChannelPublishResult;
    },
    subscriptionSet: async (caller: ConnectChannelCaller, channels: string[]): Promise<ChannelSubscriptionSetResult> => {
      const operation: CoordinatorChannelOperation = {
        type: "subscription-set",
        ownerPublicKeyHex: caller.ownerPublicKeyHex,
        caller: { kind: "connect", bsvNetwork: caller.bsvNetwork, publicKeyHex: caller.publicKeyHex, walletPublicKeyHex: caller.walletPublicKeyHex, origin: caller.origin, authorizationId: caller.authorizationId },
        channels: [...channels],
      };
      return unwrap(await coordinator.channelOperation(operation), "Channel subscription set") as ChannelSubscriptionSetResult;
    },
    release: (caller: ConnectChannelCaller): void => {
      const operation: CoordinatorChannelOperation = {
        type: "release",
        ownerPublicKeyHex: caller.ownerPublicKeyHex,
        caller: { kind: "connect", bsvNetwork: caller.bsvNetwork, publicKeyHex: caller.publicKeyHex, walletPublicKeyHex: caller.walletPublicKeyHex, origin: caller.origin, authorizationId: caller.authorizationId },
      };
      void coordinator.channelOperation(operation).catch(() => undefined);
    },
    subscribe: (handler: (event: ChannelMessageReceivedEvent) => void): (() => void) =>
      coordinator.subscribePublic(({ channel, publisherPublicKeyHex, messageId, content }) => {
        handler({ channel, publisherPublicKeyHex, messageId, content, runGeneration: coordinator.runGeneration() });
      }),
  };
}
