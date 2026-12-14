import { createConnectChainQueries } from "./connectChainQueries.js";
// packages/plugin-woc/src/wocService.ts
// WOC service：业务插件唯一依赖的 WOC 入口。
//
// 设计缘由：
//   - 内部不直接维护队列 / 限流 / 429 backoff / Web Locks 协调；
//     全部由 wocActor 通过 MessageBus 统一处理。
//   - wocService 的 public API 保持不变；每个 endpoint 内部通过
//     messageBus.request("woc.*", payload, { target: "woc", ... })
//     把请求投递给 actor mailbox。
//   - snapshot / config / dispose 委托给 actor。
//   - 业务插件禁止直接发 "woc.*" 消息；必须通过 WocService。
//   - 默认 baseUrl + requestsPerSecond 由 Coordinator bootstrap 注入；
//     service/actor 只保留运行时配置。
//   - 阶段 2：CreateWocServiceOptions.messageBus 强制必填；manifest 必须
//     传 runtime messageBus。WocServiceHandle 不再暴露 messageBus，避免
//     业务插件绕过 WocService 直接发 woc.* 消息。

import type {
  BsvNetwork,
  ChainTip,
  WocBalanceResponse,
  WocBroadcastResult,
  WocConfig,
  WocHistoryPage,
  WocQueueSnapshot,
  WocRequestOptions,
  WocQueryTransport,
  WocWorkerBroadcastService,
  WocTransactionObservation,
  WocSpentOutput,
  WocOutpoint,
  WocSpentResult,
  WocUnconfirmedHistory,
  WocUtxoResponse
} from "@keymaster/contracts";
import type { MessageBus } from "webloom-framework";
import { WOC_PRIORITY } from "@keymaster/contracts";
import { createWocActor, type WocActorHandle } from "./wocActor.js";
import {
  WOC_MSG,
  type WocBalancePayload,
  type WocBroadcastPayload,
  type WocHistoryPayload,
  type WocChainHeightPayload,
  type WocSpentOutputPayload,
  type WocSpentOutputsPayload,
  type WocTransactionObservationPayload,
  type WocRawTransactionPayload,
  type WocUtxosPayload
} from "./wocMessages.js";

export interface WocServiceHandle extends WocQueryTransport, WocWorkerBroadcastService {
  /** 钱包后台高度同步使用的节点查询。 */
  getChainTip(network: BsvNetwork, options?: WocRequestOptions): Promise<ChainTip>;
  /** 保留兼容的异步就绪钩子；配置已由 Coordinator bootstrap 提供。 */
  ready(): Promise<void>;
  /** 停止调度器(用于测试)。 */
  dispose(): void;
}

export interface CreateWocServiceOptions {
  /**
   * 必填：actor 挂载的 messageBus。
   * 生产环境必须传 runtime messageBus；测试场景用 createMessageBus() 显式传入。
   * 不传时 createWocService 立即抛错，避免误用。
   */
  messageBus: MessageBus;
  /** Coordinator bootstrap 提供的运行时配置；service 不负责持久化。 */
  initialConfig?: Partial<WocConfig>;
  /** 当前钱包网络；缺省 RPS 按此网络显式查询。setup 可能早于钱包就绪，首次需要缺省时才调用。 */
  network: () => BsvNetwork;
}

export function createWocService(options: CreateWocServiceOptions): WocServiceHandle {
  if (!options || !options.messageBus) {
    throw new Error("createWocService: messageBus is required");
  }
  if (typeof options.network !== "function") {
    throw new Error("createWocService: network is required");
  }
  const messageBus: MessageBus = options.messageBus;
  const actor: WocActorHandle = createWocActor({ initialConfig: options.initialConfig, network: options.network });
  actor.attach(messageBus);

  function priorityOf(p?: WocRequestOptions["priority"]): number {
    return WOC_PRIORITY[p ?? "background"];
  }

  function dispatchOptions(opts?: WocRequestOptions) {
    return {
      target: "woc" as const,
      priority: priorityOf(opts?.priority),
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs
    };
  }

  async function getRawTransaction(network: BsvNetwork, txid: string, opts?: WocRequestOptions): Promise<string> {
      const payload: WocRawTransactionPayload = { network, txid, priority: opts?.priority ?? "background", signal: opts?.signal, timeoutMs: opts?.timeoutMs };
      return messageBus.request<WocRawTransactionPayload, string>(WOC_MSG.TX_RAW, payload, dispatchOptions(opts));
    }

  return {
    ...createConnectChainQueries(
      (network, path, opts) => messageBus.request(WOC_MSG.CHAIN_READ, {
        network, path, priority: opts?.priority, timeoutMs: opts?.timeoutMs,
      }, dispatchOptions(opts)), getRawTransaction,
      (network, input, opts) => messageBus.request(WOC_MSG.CHAIN_TRANSACTION_BATCH, {
        network, ...input, priority: opts?.priority, timeoutMs: opts?.timeoutMs,
      }, dispatchOptions(opts))),
    getRawTransaction,
    ready: () => actor.ready(),
    getConfig: () => actor.getConfig(),
    updateConfig: (input) => actor.updateConfig(input),
    onConfigChange: (h) => actor.onConfigChange(h),
    getQueueSnapshot: () => actor.getQueueSnapshot(),
    onQueueChange: (h) => actor.onQueueChange(h),

    async getAddressConfirmedBalance(
      network: BsvNetwork,
      address: string,
      opts?: WocRequestOptions
    ): Promise<WocBalanceResponse> {
      const payload: WocBalancePayload = {
        network,
        address,
        priority: opts?.priority ?? "background",
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs
      };
      return messageBus.request<WocBalancePayload, WocBalanceResponse>(
        WOC_MSG.BALANCE_CONFIRMED,
        payload,
        dispatchOptions(opts)
      );
    },

    async getAddressUnconfirmedBalance(
      network: BsvNetwork,
      address: string,
      opts?: WocRequestOptions
    ): Promise<WocBalanceResponse> {
      const payload: WocBalancePayload = {
        network,
        address,
        priority: opts?.priority ?? "background",
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs
      };
      return messageBus.request<WocBalancePayload, WocBalanceResponse>(
        WOC_MSG.BALANCE_UNCONFIRMED,
        payload,
        dispatchOptions(opts)
      );
    },

    async getAddressUnspentAll(
      network: BsvNetwork,
      address: string,
      opts?: WocRequestOptions
    ): Promise<WocUtxoResponse[]> {
      const payload: WocUtxosPayload = {
        network,
        address,
        priority: opts?.priority ?? "background",
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs
      };
      return messageBus.request<WocUtxosPayload, WocUtxoResponse[]>(
        WOC_MSG.UTXOS_ALL,
        payload,
        dispatchOptions(opts)
      );
    },

    async getAddressesConfirmedBalances(
      network: BsvNetwork,
      addresses: string[],
      opts?: WocRequestOptions
    ): Promise<WocBalanceResponse[]> {
      return Promise.all(addresses.map((a) => this.getAddressConfirmedBalance(network, a, opts)));
    },
    async getAddressesUnconfirmedBalances(
      network: BsvNetwork,
      addresses: string[],
      opts?: WocRequestOptions
    ): Promise<WocBalanceResponse[]> {
      return Promise.all(addresses.map((a) => this.getAddressUnconfirmedBalance(network, a, opts)));
    },
    async listAddressConfirmedHistory(
      network: BsvNetwork,
      address: string,
      page: { limit?: number; page?: number; nextPageToken?: string } | undefined,
      opts?: WocRequestOptions
    ): Promise<WocHistoryPage> {
      const payload: WocHistoryPayload = {
        network,
        address,
        page,
        priority: opts?.priority ?? "background",
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs
      };
      return messageBus.request<WocHistoryPayload, WocHistoryPage>(
        WOC_MSG.HISTORY_CONFIRMED,
        payload,
        dispatchOptions(opts)
      );
    },

    async listAddressUnconfirmedHistory(
      network: BsvNetwork,
      address: string,
      opts?: WocRequestOptions
    ): Promise<WocUnconfirmedHistory> {
      const payload: WocHistoryPayload = {
        network,
        address,
        priority: opts?.priority ?? "background",
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs
      };
      return messageBus.request<WocHistoryPayload, WocUnconfirmedHistory>(
        WOC_MSG.HISTORY_UNCONFIRMED,
        payload,
        dispatchOptions(opts)
      );
    },

    async listAddressesHistory(
      network: BsvNetwork,
      addresses: string[],
      page: { limit?: number; page?: number; nextPageToken?: string } | undefined,
      opts?: WocRequestOptions
    ): Promise<WocHistoryPage> {
      const results = await Promise.allSettled(
        addresses.map((a) => this.listAddressConfirmedHistory(network, a, page, opts))
      );
      const items = results.flatMap((r) => (r.status === "fulfilled" ? r.value.items : []));
      const tokens = results.map((r) => (r.status === "fulfilled" ? r.value.nextPageToken : undefined));
      const nextPageToken = tokens.find((t): t is string => typeof t === "string" && t.length > 0);
      return { items, nextPageToken };
    },

    async getTransactionObservation(
      network: BsvNetwork,
      canonicalTxid: string,
      opts?: WocRequestOptions
    ): Promise<WocTransactionObservation> {
      const payload: WocTransactionObservationPayload = {
        network,
        canonicalTxid,
        priority: opts?.priority ?? "background",
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs
      };
      return messageBus.request<WocTransactionObservationPayload, WocTransactionObservation>(
        WOC_MSG.TX_OBSERVATION,
        payload,
        dispatchOptions(opts)
      );
    },

    async getFeeRecommendation(network: BsvNetwork, opts?: WocRequestOptions) {
      const payload: WocChainHeightPayload = { network, priority: opts?.priority ?? "background", signal: opts?.signal, timeoutMs: opts?.timeoutMs };
      return messageBus.request<WocChainHeightPayload, import("@keymaster/contracts").WocFeeRecommendation>(WOC_MSG.FEE_RECOMMENDATION, payload, dispatchOptions(opts));
    },

    async getChainTip(network: BsvNetwork, opts?: WocRequestOptions): Promise<ChainTip> {
      const payload: WocChainHeightPayload = {
        network,
        priority: opts?.priority ?? "background",
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      };
      return messageBus.request<WocChainHeightPayload, ChainTip>(WOC_MSG.CHAIN_HEIGHT, payload, dispatchOptions(opts));
    },

    async getSpentOutput(network: BsvNetwork, txid: string, vout: number, opts?: WocRequestOptions): Promise<WocSpentOutput | null> {
      const payload: WocSpentOutputPayload = {
        network, txid, vout,
        priority: opts?.priority ?? "background",
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      };
      return messageBus.request<WocSpentOutputPayload, WocSpentOutput | null>(WOC_MSG.TX_SPENT_OUTPUT, payload, dispatchOptions(opts));
    },

    async getSpentOutputs(network: BsvNetwork, outpoints: WocOutpoint[], opts?: WocRequestOptions): Promise<WocSpentResult[]> {
      const payload: WocSpentOutputsPayload = { network, outpoints: outpoints.map(p => ({ ...p })), priority: opts?.priority ?? "background", signal: opts?.signal, timeoutMs: opts?.timeoutMs };
      return messageBus.request<WocSpentOutputsPayload, WocSpentResult[]>(WOC_MSG.TX_SPENT_OUTPUTS, payload, dispatchOptions(opts));
    },

    async broadcast(
      network: BsvNetwork,
      rawTxHex: string,
      opts?: Omit<WocRequestOptions, "priority">
    ): Promise<WocBroadcastResult> {
      const payload: WocBroadcastPayload = {
        network,
        rawTxHex,
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
        diagnostic: opts?.diagnostic
      };
      // broadcast 优先级内部强制为 broadcast，调用方不能降级。
      return messageBus.request<WocBroadcastPayload, WocBroadcastResult>(
        WOC_MSG.TX_BROADCAST,
        payload,
        {
          target: "woc",
          priority: WOC_PRIORITY.broadcast,
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs
        }
      );
    },

    dispose() {
      actor.dispose();
    }
  };
}
