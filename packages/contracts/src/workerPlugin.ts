import type { BackgroundTaskDefinition } from "./background.js";

/** 任务定义归插件；调度器返回可取消且可等待的注册句柄。 */
export interface WorkerTaskRegistration {
  revoke(): void;
  dispose(): Promise<void>;
}

export interface WorkerTaskRegistrar {
  register(task: BackgroundTaskDefinition & { unitId: string; syncPolicy?: "managed" | "smart" | "fixed" }, assertActive: () => void): Promise<WorkerTaskRegistration>;
}

/** 公共准入只返回本次调用的有效性检查，不泄露可变 peer/session。 */
export interface WorkerCallAdmission {
  authorize(call: import("webloom-framework").HandlerCallContext): () => void;
}

/** 插件声明自己的并发/撤销策略；公共准入不解析领域命令。 */
export interface WorkerRequestPolicy {
  scheduling: "serial" | "parallel";
  cleanupOnly?: boolean;
  validateEpoch?: boolean;
}
export interface WorkerRequestCall { peerId: string; requestId: string; signal?: AbortSignal }
export interface WorkerRequestPreparation { signal?: AbortSignal; dispose(response?: import("./sessionCoordinator.js").CoordinatorResponse): void }
export interface WorkerRequestRoute {
  kinds: readonly string[];
  policy(request: { kind: string }): WorkerRequestPolicy;
  execute(request: { kind: string }, call: WorkerRequestCall): Promise<import("./sessionCoordinator.js").CoordinatorResponse>;
  stale?(request: { kind: string }, call: WorkerRequestCall): Promise<import("./sessionCoordinator.js").CoordinatorResponse | undefined>;
  prepare?(request: { kind: string }, call: WorkerRequestCall): WorkerRequestPreparation;
}
/** 内部路由直接使用声明；Coordinator 按 kind 索引负责分发与重复注册冲突。 */
export function defineWorkerRequestRoute<Request extends { kind: string }>(definition: {
  kinds: readonly Request["kind"][];
  policy(request: Request): WorkerRequestPolicy;
  execute(request: Request, call: WorkerRequestCall): Promise<import("./sessionCoordinator.js").CoordinatorResponse>;
  stale?(request: Request, call: WorkerRequestCall): Promise<import("./sessionCoordinator.js").CoordinatorResponse | undefined>;
  prepare?(request: Request, call: WorkerRequestCall): WorkerRequestPreparation;
}): WorkerRequestRoute {
  return definition;
}
