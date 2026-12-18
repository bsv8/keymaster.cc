import { assemblePlugin, bindApi } from "webloom-framework";
import contract from "../public/worker.js";
import {
  SETTINGS_SERVICE_CAPABILITY,
  traceDev, type SettingsService,
} from "@keymaster/contracts";
import { SETTINGS_PRIVATE_COMMAND, SETTINGS_PRIVATE_EVENTS, type SettingsWorkerSnapshot } from "../settingsWorkerContract.js";
import type { WalletSettings } from "../assembly.js";

export default function createSettingsWorkerPlugin(binding: () => WalletSettings) {
  return assemblePlugin(contract, "shared-worker", async (ctx) => {
    // Storage 单元在解锁时可以继续运行，文件根随会话重绑。
    const streamPeers = new Map<string, () => void>();
    const notify = () => { for (const push of [...streamPeers.values()]) push(); };
    let active: WalletSettings | undefined;
    function current() {
      ctx.scope.assertActive();
      const next = binding();
      if (next !== active) {
        active?.listeners.delete(notify);
        active = next;
        next.listeners.add(notify);
      }
      return next;
    }
    const service: SettingsService = {
      get: key => current().service.get(key),
      inspect: key => current().service.inspect(key),
      getMany: keys => current().service.getMany(keys),
      overrides: keys => current().service.overrides(keys),
      clear: keys => current().service.clear(keys),
      set: (key, value) => current().service.set(key, value),
      patch: (changes, revision) => current().service.patch(changes, revision),
      setMany: changes => current().service.setMany(changes),
      subscribe: (keys, handler) => current().service.subscribe(keys, handler),
      subscribeMany: (keys, handler) => current().service.subscribeMany(keys, handler),
      resetAll: () => current().service.resetAll(),
      acquireBudgetLease: () => current().service.acquireBudgetLease(),
      releaseBudgetLease: leaseId => current().service.releaseBudgetLease(leaseId),
    };
    const buildSnapshot = (): SettingsWorkerSnapshot => current().snapshot();

    // 订阅随 WebLoom Scope 释放：实例撤销时解除，避免旧实例写入新钱包。
    const originalSubscribe = service.subscribe.bind(service);
    const scopedSubscribe = ((keys, handler) => {
      const off = (originalSubscribe as (k: never, h: never) => () => void)(keys as never, handler as never);
      const revoke = () => off();
      ctx.scope.signal.addEventListener("abort", revoke, { once: true });
      return () => {
        revoke();
        ctx.scope.signal.removeEventListener("abort", revoke);
      };
    }) as typeof service.subscribe;
    const serviceWithScope: typeof service = {
      ...service,
      subscribe: scopedSubscribe,
      subscribeMany: ((keys, handler) => scopedSubscribe(keys as never, handler as never)) as typeof service.subscribeMany,
    };

    ctx.handlePrivate(SETTINGS_PRIVATE_COMMAND, async (command) => {
      traceDev("settings", "private.command.received", () => ({ type: (command as { type?: unknown }).type }));
      switch (command.type) {
        case "snapshot": {
          await current().ready();
          return { snapshot: buildSnapshot() };
        }
        case "get": {
          const value = await service.get(command.key);
          return { snapshot: buildSnapshot(), value };
        }
        case "inspect": {
          const value = await service.inspect(command.key);
          return { snapshot: buildSnapshot(), value };
        }
        case "getMany": {
          const value = await service.getMany(command.keys);
          return { snapshot: buildSnapshot(), value };
        }
        case "set": {
          await service.set(command.key, command.value as never);
          return { snapshot: buildSnapshot() };
        }
        case "patch": {
          await service.patch(command.changes as never, command.expectedRevision);
          return { snapshot: buildSnapshot() };
        }
        case "resetAll": {
          await service.resetAll();
          return { snapshot: buildSnapshot() };
        }
        default:
          throw new Error("Unknown Settings command");
      }
    });

    ctx.handlePrivate(SETTINGS_PRIVATE_EVENTS, (_request, call) => {
      const queue: Array<{ type: "state"; snapshot: SettingsWorkerSnapshot }> = [];
      let wake: (() => void) | undefined;
      let closed = false;
      const id = `stream:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
      const push = () => {
        if (closed) return;
        queue.length = 0;
        queue.push({ type: "state", snapshot: buildSnapshot() });
        wake?.();
      };
      streamPeers.set(id, push);
      queue.push({ type: "state", snapshot: buildSnapshot() });
      const stop = () => {
        closed = true;
        streamPeers.delete(id);
        wake?.();
      };
      call.signal.addEventListener("abort", stop, { once: true });
      return (async function* () {
        try {
          while (!closed) {
            if (queue.length) {
              yield queue.shift()!;
              continue;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = undefined;
          }
        } finally {
          call.signal.removeEventListener("abort", stop);
          if (streamPeers.get(id) === push) streamPeers.delete(id);
        }
      })();
    });

    ctx.scope.onRevoke(() => {
      streamPeers.clear();
      active?.listeners.delete(notify);
    });

    return [bindApi(SETTINGS_SERVICE_CAPABILITY, serviceWithScope)];
  }, [SETTINGS_PRIVATE_COMMAND, SETTINGS_PRIVATE_EVENTS]);
}
