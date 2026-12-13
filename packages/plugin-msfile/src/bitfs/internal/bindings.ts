import type { BitfsFunding } from "@keymaster/plugin-p2pkh/public/funding";
import type { BsvNetwork, ChainHeightSnapshot, BorrowedModuleFileStore, WocWorkerChainPort } from "@keymaster/contracts";

interface Binding {
  settings: BorrowedModuleFileStore;
  journal: BorrowedModuleFileStore;
  funding(): BitfsFunding;
  height(): ChainHeightSnapshot | undefined;
  chain(): WocWorkerChainPort | undefined;
}

/** SDK 回调晚于单元退出时，不能取得上一代的文件句柄或撤销新绑定。 */
export function createBitfsBindings(options: {
  network(): BsvNetwork;
  dev: boolean;
  allowLoopback?: string;
  maxFeeSatoshis?: string;
  fixtureHeight(): ChainHeightSnapshot | undefined;
}) {
  let active: Binding | undefined;

  async function blockHeight(network: BsvNetwork): Promise<number> {
    const snapshot = active?.height() ?? options.fixtureHeight();
    if (!snapshot?.available || snapshot.network !== network || !Number.isSafeInteger(snapshot.height) || snapshot.height < 0) {
      throw new Error(`BitFS ${network} 链高度尚未由统一同步任务提供`);
    }
    return snapshot.height;
  }

  function allowLoopback(): boolean {
    return options.dev === true || (options.network() === "test" && options.allowLoopback === "true");
  }

  function maxFeeSatoshis(): number {
    const raw = options.maxFeeSatoshis;
    if (raw === undefined || raw === "") return 10_000;
    if (!/^[1-9][0-9]{0,6}$/u.test(raw)) throw new Error("BitFS 手续费上限配置无效");
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error("BitFS 手续费上限配置无效");
    return value;
  }

  return {
    blockHeight, allowLoopback, maxFeeSatoshis,
    bind(binding: Binding) {
      active = binding;
      return () => { if (active === binding) active = undefined; };
    },
    funding() {
      if (!active) throw new Error("BitFS funding is unavailable");
      return active.funding();
    },
    chain: () => active?.chain(),
    store(purpose: "settings" | "journal") {
      if (!active) throw new Error("BitFS storage is unavailable");
      return active[purpose];
    },
  };
}
