import { type NetworkIdentity, sameNetworkIdentity } from "@keymaster/contracts";
// packages/plugin-background/src/backgroundService.ts
// 后台任务平台实现。
// 施工单 002 硬切换：删除所有 leader 选举逻辑，由 Coordinator 统一管理。
//
// 设计缘由：
//   - 任务注册 -> 调度 -> 运行 -> 状态变更订阅。
//   - 同 task id 不并发：使用独立 runPromise 锁；cancel 必须等旧实例真正退出。
//   - cancel 仅 abort 当前轮；不影响未来定时调度。
//   - 失败不是稳态：保留错误信息后自动回到 idle 等待下一周期。
//   - blocked 是门禁阻塞状态：Vault 锁定、walletState 初始化中、无 active key。
//   - 页面 visibility 变化与定时器节流恢复时只合并为一次 run。
//   - 施工单 002：删除 leader lock、BroadcastChannel 选举、follower 转发等逻辑。
//     所有 tab 共享 Coordinator，不再需要跨 tab 协调。

import type {
  BackgroundRegistry,
  BackgroundService,
  BackgroundSyncSettings,
  BackgroundTaskContext,
  BackgroundTaskDefinition,
  BackgroundTaskKeyScope,
  BackgroundTaskProgress,
  BackgroundTaskSnapshot,
  BackgroundTaskState,
  BackgroundCommandResult
} from "@keymaster/contracts";
import {
  BACKGROUND_MANAGED_SYNC_TASK_IDS,
  BACKGROUND_REGISTRY_CAPABILITY,
  BACKGROUND_SERVICE_CAPABILITY,
  backgroundSyncDefaultIntervalMs,
  isValidBackgroundSyncIntervalMs
} from "@keymaster/contracts";

interface TaskRuntime {
  def: BackgroundTaskDefinition;
  state: BackgroundTaskState;
  progress?: BackgroundTaskProgress;
  lastStartedAt?: string;
  lastCompletedAt?: string;
  lastAttemptAt?: string;
  nextRunAt?: string;
  error?: string;
  blockedReason?: import("@keymaster/contracts").I18nText;
  rerunRequested: boolean;
  ctl?: AbortController;
  runPromise?: Promise<void>;
  lastScheduledAt?: number;
}

/** 默认设置：所有任务使用平台缺省间隔（5 分钟）。 */
const DEFAULT_SYNC_SETTINGS: BackgroundSyncSettings = {
  taskIntervals: {}
};

/**
 * 归一化同步管理设置：只保留已登记任务与合法间隔；非法值直接丢弃。
 * 设计缘由（2026-09-26）：合法间隔含自定义整秒值，因此判定走
 * `isValidBackgroundSyncIntervalMs`，不再用预设白名单。
 */
function normalizeBackgroundSyncSettings(settings: BackgroundSyncSettings | undefined): BackgroundSyncSettings {
  const taskIntervals: Record<string, number> = {};
  for (const taskId of BACKGROUND_MANAGED_SYNC_TASK_IDS) {
    const raw = settings?.taskIntervals?.[taskId];
    if (isValidBackgroundSyncIntervalMs(raw)) taskIntervals[taskId] = raw;
  }
  return { taskIntervals };
}

/** managed 任务的当前间隔；未配置时使用该任务在指定网络的缺省间隔。网络必须显式传递。 */
function managedIntervalFor(network: import("@keymaster/contracts").BsvNetwork, settings: BackgroundSyncSettings, taskId: string): number {
  const configured = settings.taskIntervals[taskId];
  return typeof configured === "number" ? configured : backgroundSyncDefaultIntervalMs(network, taskId);
}

/** 普通事件冷却时间：2 分钟。 */
const COOLDOWN_MS = 2 * 60 * 1000;

/**
 * 把 task 定义上的 keyScope 统一归一为对象或 undefined。
 */
function resolveKeyScope(
  def: BackgroundTaskDefinition
): BackgroundTaskKeyScope | undefined {
  const raw = def.keyScope;
  if (!raw) return undefined;
  if (typeof raw === "function") {
    try {
      return raw();
    } catch {
      return undefined;
    }
  }
  return raw;
}

export interface BackgroundServiceHandle extends BackgroundService {
  dispose(): void;
}

export interface CreateBackgroundServiceOptions {
}

/**
 * 创建后台任务服务。
 * 施工单 002：删除所有 leader 选举逻辑，由 Coordinator 统一管理。
 */
export function createBackgroundService(_options: CreateBackgroundServiceOptions = {}): BackgroundServiceHandle {
  const tasks = new Map<string, TaskRuntime>();
  const cooldownMap = new Map<string, number>();
  const listeners = new Set<(s: BackgroundTaskSnapshot[]) => void>();
  let intervalTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let scheduleSettings: BackgroundSyncSettings = { ...DEFAULT_SYNC_SETTINGS };

  function snapshot(task: TaskRuntime): BackgroundTaskSnapshot {
    return {
      id: task.def.id,
      pluginId: task.def.pluginId,
      unitId: task.def.unitId,
      // Window BackgroundService 的实例由自身注册表管理；旧定义没有
      // Coordinator instanceId 时保持缺省，避免伪造跨 Worker 身份。
      label: typeof task.def.label === "string" ? task.def.label : task.def.label.fallback,
      state: task.state,
      progress: task.progress,
      lastStartedAt: task.lastStartedAt,
      lastCompletedAt: task.lastCompletedAt,
      lastAttemptAt: task.lastAttemptAt,
      nextRunAt: task.nextRunAt,
      error: task.error,
      blockedReason: task.blockedReason,
      keyScope: resolveKeyScope(task.def)
    };
  }

  function snapshotList(): BackgroundTaskSnapshot[] {
    return [...tasks.values()].map(snapshot);
  }

  function notifyListeners() {
    const list = snapshotList();
    for (const l of listeners) l(list);
  }

  function emitAll() {
    notifyListeners();
  }

  /**
   * 读取后台同步设置。
   */
  function loadScheduleSettings(): BackgroundSyncSettings {
    return { ...scheduleSettings };
  }

  /**
   * 保存后台同步设置。
   */
  function saveScheduleSettings(settings: BackgroundSyncSettings): void {
    scheduleSettings = { ...settings };
  }

  function register(def: BackgroundTaskDefinition) {
    if (tasks.has(def.id)) {
      throw new Error(`Background task id "${def.id}" is already registered`);
    }
    const t: TaskRuntime = {
      def,
      state: "idle",
      rerunRequested: false
    };
    tasks.set(def.id, t);
    scheduleNext(t);
    emitAll();
  }

  function unregister(id: string): void {
    const task = tasks.get(id);
    if (!task) throw new Error(`Background task id "${id}" is not registered`);
    task.rerunRequested = false;
    task.ctl?.abort();
    tasks.delete(id);
    emitAll();
  }

  function list(): BackgroundTaskDefinition[] {
    return [...tasks.values()].map((t) => t.def);
  }

  function getDef(id: string) {
    return tasks.get(id)?.def;
  }

  /**
   * 计算任务的下一次运行时间。
   * managed 任务读取同步管理设置；间隔 0 表示关闭自动同步。
   */
  function scheduleNext(t: TaskRuntime) {
    let interval: number | undefined;

    if ((BACKGROUND_MANAGED_SYNC_TASK_IDS as readonly string[]).includes(t.def.id)) {
      const settings = loadScheduleSettings();
      interval = managedIntervalFor(networkOfTask(t.def), settings, t.def.id);
    } else {
      interval = t.def.intervalMs;
    }

    if (interval == null) {
      t.nextRunAt = undefined;
      return;
    }

    if (interval <= 0) {
      t.nextRunAt = undefined;
      t.lastScheduledAt = undefined;
      return;
    }

    const now = Date.now();
    const next = new Date(now + interval).toISOString();
    t.nextRunAt = next;
    t.lastScheduledAt = now;
  }

  /**
   * 重新计算所有 managed 任务的下一次运行时间。
   */
  function recalculateManagedSchedule(): void {
    for (const t of tasks.values()) {
      if ((BACKGROUND_MANAGED_SYNC_TASK_IDS as readonly string[]).includes(t.def.id)) {
        scheduleNext(t);
      }
    }
    emitAll();
  }

  /**
   * 执行单个任务。
   */
  async function runOne(t: TaskRuntime, reason: string): Promise<void> {
    if (t.runPromise) {
      t.rerunRequested = true;
      return t.runPromise;
    }
    t.state = "queued";
    t.rerunRequested = false;
    t.blockedReason = undefined;
    emitAll();

    const promise = (async () => {
      // canRun 检查
      try {
        if (t.def.canRun) {
          const eligibility = await t.def.canRun();
          if (!eligibility.ready) {
            t.state = "blocked";
            t.blockedReason = eligibility.reason;
            t.lastAttemptAt = new Date().toISOString();
            scheduleNext(t);
            emitAll();
            return;
          }
        }
      } catch (err) {
        t.state = "blocked";
        t.blockedReason = { key: "background.blocked.canRunError", fallback: err instanceof Error ? err.message : String(err) };
        t.lastAttemptAt = new Date().toISOString();
        scheduleNext(t);
        emitAll();
        return;
      }

      t.state = "running";
      t.error = undefined;
      t.blockedReason = undefined;
      t.lastStartedAt = new Date().toISOString();
      t.lastAttemptAt = t.lastStartedAt;
      t.ctl = new AbortController();
      emitAll();

      const ctx: BackgroundTaskContext = {
        signal: t.ctl.signal,
        reason,
        reportProgress(progress) {
          t.progress = progress;
          emitAll();
        }
      };

      try {
        await t.def.run(ctx);
        if (t.ctl?.signal.aborted) {
          t.state = "idle";
        } else {
          t.state = "idle";
          t.lastCompletedAt = new Date().toISOString();
          t.progress = undefined;
          t.error = undefined;
        }
      } catch (err) {
        if (t.ctl?.signal.aborted) {
          t.state = "idle";
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          t.error = msg;
          t.state = "idle";
        }
      } finally {
        t.ctl = undefined;
        scheduleNext(t);
        emitAll();
        const cooldownKey = `${t.def.id}:${resolveKeyScope(t.def)?.publicKeyHex ?? "global"}`;
        cooldownMap.set(cooldownKey, Date.now());
      }
    })();

    t.runPromise = promise;
    try {
      await promise;
    } finally {
      t.runPromise = undefined;
      emitAll();
      if (t.rerunRequested && !disposed) {
        t.rerunRequested = false;
        queueMicrotask(() => {
          if (!t.runPromise && !disposed) {
            void runOne(t, "rerun");
          }
        });
      }
    }
  }

  async function awaitIdle(t: TaskRuntime): Promise<void> {
    while (t.runPromise) {
      try {
        await t.runPromise;
      } catch {
        // 内部已处理
      }
    }
  }

  /** managed 任务是否被「同步管理」关闭（间隔 0）。任务所属钱包网络必须显式可解析。 */
  function isManagedTaskOff(t: TaskRuntime): boolean {
    if (!(BACKGROUND_MANAGED_SYNC_TASK_IDS as readonly string[]).includes(t.def.id)) return false;
    return managedIntervalFor(networkOfTask(t.def), loadScheduleSettings(), t.def.id) <= 0;
  }

  /** 从任务归属解析钱包网络；无归属时拒绝静默回退，调用方必须显式提供。 */
  function networkOfTask(def: BackgroundTaskDefinition): import("@keymaster/contracts").BsvNetwork {
    const network = resolveKeyScope(def)?.bsvNetwork;
    if (network !== "main" && network !== "test") throw new Error("background task requires explicit wallet network");
    return network;
  }

  /**
   * 触发任务运行（内部领域事件 API）。
   */
  function trigger(id: string, reason = "interval"): void {
    const t = tasks.get(id);
    if (!t) return;

    // 关闭的任务不响应自动触发；托盘「立即同步一次」仍然有效。
    if (isManagedTaskOff(t) && reason !== "manual") return;

    // 冷却检查
    if (reason !== "manual" && reason !== "first-sync") {
      const cooldownKey = `${id}:${resolveKeyScope(t.def)?.publicKeyHex ?? "global"}`;
      const lastRun = cooldownMap.get(cooldownKey);
      if (lastRun && Date.now() - lastRun < COOLDOWN_MS) {
        t.rerunRequested = true;
        return;
      }
    }

    void runOne(t, reason);
  }

  /**
   * 立即同步一次（UI 手动 API）。
   */
  async function runNow(id: string): Promise<BackgroundCommandResult> {
    const t = tasks.get(id);
    if (!t) return { status: "validation-error", message: "Task not found" };
    if (t.runPromise) return { status: "already-running" };
    void runOne(t, "manual");
    return { status: "accepted" };
  }

  /**
   * 取消当前运行。
   * 施工单 002：cancel 必须清除 rerunRequested，避免取消后立即重新运行。
   */
  async function cancel(id: string): Promise<BackgroundCommandResult> {
    const t = tasks.get(id);
    if (!t) return { status: "validation-error", message: "Task not found" };
    t.rerunRequested = false;
    if (t.ctl) {
      t.ctl.abort();
    }
    await awaitIdle(t);
    return { status: "accepted" };
  }

  /**
   * 取消指定 key namespace 下所有 task。
   */
  async function cancelByKey(identity: NetworkIdentity): Promise<BackgroundCommandResult> {
    const toCancel: TaskRuntime[] = [];
    for (const t of tasks.values()) {
      const ks = resolveKeyScope(t.def);
      if (ks && sameNetworkIdentity(ks, identity)) {
        toCancel.push(t);
      }
    }
    for (const t of toCancel) {
      if (t.ctl) t.ctl.abort();
    }
    for (const t of toCancel) {
      await awaitIdle(t);
    }
    return { status: "accepted" };
  }

  function listTaskSnapshots(): BackgroundTaskSnapshot[] {
    return snapshotList();
  }

  function onTaskSnapshotsChanged(handler: (snapshots: BackgroundTaskSnapshot[]) => void): () => void {
    listeners.add(handler);
    handler(snapshotList());
    return () => { listeners.delete(handler); };
  }

  function getScheduleSettings(): BackgroundSyncSettings {
    return loadScheduleSettings();
  }

  async function updateScheduleSettings(settings: BackgroundSyncSettings): Promise<BackgroundCommandResult> {
    saveScheduleSettings(normalizeBackgroundSyncSettings(settings));
    recalculateManagedSchedule();
    return { status: "accepted" };
  }

  /**
   * 设置定时器，定期触发任务。
   */
  function startScheduler(): void {
    if (intervalTimer) return;
    intervalTimer = setInterval(() => {
      if (disposed) return;
      const now = Date.now();
      for (const t of tasks.values()) {
        if (t.nextRunAt && new Date(t.nextRunAt).getTime() <= now) {
          void runOne(t, "interval");
        }
      }
    }, 10_000); // 每 10 秒检查一次
  }

  function stopScheduler(): void {
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = undefined;
    }
  }

  /**
   * 处理 Vault 锁定事件。
   */
  function onVaultLocked(): void {
    for (const t of tasks.values()) {
      const ks = resolveKeyScope(t.def);
      if (ks?.publicKeyHex) {
        // Vault 锁定时，标记任务为 blocked
        if (t.state === "running" || t.state === "queued") {
          t.state = "blocked";
          t.blockedReason = { key: "background.blocked.unlock", fallback: "Vault locked" };
          if (t.ctl) t.ctl.abort();
        }
      }
    }
    emitAll();
  }

  /**
   * 处理 Vault 解锁事件。
   */
  function onVaultUnlocked(): void {
    for (const t of tasks.values()) {
      if (t.state === "blocked") {
        const reason = t.blockedReason;
        if (reason && typeof reason === "object" && "key" in reason && reason.key === "background.blocked.unlock") {
          t.state = "idle";
          t.blockedReason = undefined;
          scheduleNext(t);
        }
      }
    }
    emitAll();
  }

  // 启动定时器
  startScheduler();

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stopScheduler();
    for (const t of tasks.values()) {
      if (t.ctl) t.ctl.abort();
    }
    tasks.clear();
    listeners.clear();
  }

  return {
    listTaskSnapshots,
    onTaskSnapshotsChanged,
    runNow,
    trigger,
    cancel,
    cancelByKey,
    getScheduleSettings,
    updateScheduleSettings,
    dispose,
    // Registry 接口
    register,
    unregister,
    list,
    get: getDef
  } as BackgroundServiceHandle & BackgroundRegistry;
}

/**
 * 创建 background bundle（registry + service）。
 * 设计缘由：manifest 需要同时获取 registry 和 service。
 */
export function createBackgroundBundle(options: CreateBackgroundServiceOptions = {}): {
  registry: BackgroundRegistry;
  service: BackgroundServiceHandle;
} {
  const service = createBackgroundService(options);
  return {
    registry: service as unknown as BackgroundRegistry,
    service
  };
}

// Re-export capability keys
export { BACKGROUND_REGISTRY_CAPABILITY, BACKGROUND_SERVICE_CAPABILITY };
