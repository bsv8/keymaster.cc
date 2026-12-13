import { eventApi, viewApi, RESOURCE_REGISTRY } from "webloom-framework";
import type { ProtocolMethod } from "./protocol.js";
// packages/contracts/src/plugin.ts
// 插件契约：描述 PluginManifest、PluginContext、PluginDependency。
// 这是 plugin host 装载插件的唯一入口；plugin 通过 setup(ctx) 暴露能力，
// 并在 revoke / unregister 时由 host 调用 teardown 释放资源。

import type {
  Capability,
  CapabilityDependency,
  CapabilityDescriptor,
  CapabilityClient,
  LocalCapability,
  LocalServiceOf,
  PluginContext as WebLoomPluginContext,
  PluginManifest as WebLoomPluginManifest,
  PluginSetup as WebLoomPluginSetup,
  RuntimeUnitDependency as WebLoomRuntimeUnitDependency,
  RuntimeUnitDescriptor as WebLoomRuntimeUnitDescriptor,
  PluginState as WebLoomPluginState,
  PluginGraph as WebLoomPluginGraph,
  PluginReverseDep as WebLoomPluginReverseDep,
} from "webloom-framework";
import type {
  LifecycleDisposeResult,
  LifecycleScope,
  RuntimeKind,
} from "webloom-framework";
import type { KeymasterScopeKind } from "./keymasterLifecycle.js";
import type {
  KeymasterWebLoomContext,
  KeymasterWebLoomManifest,
  KeymasterContextExtension,
  KeymasterPluginConfig,
} from "./webloom.js";
import type { I18nPluginResources } from "./i18n.js";
import type { PluginBusinessContribution } from "./business.js";
import type { PluginStorageDeclaration } from "./storage/access.js";
import type { BorrowedModuleFileStore } from "./storage/files.js";
import type { PluginPermission } from "./keymasterLifecycle.js";

/**
 * Keymaster 插件运行时上下文。
 *
 * 通用字段唯一继承自 WebLoom 泛型 Context；Storage 和 Coordinator
 * 仍以 Keymaster 的平铺领域扩展保留，避免一次性改动全部业务插件调用点。
 * 同一批领域字段也同时位于 `ctx.extension`，供新代码逐步迁移。
 */
export interface PluginContext extends KeymasterWebLoomContext {
}

/** 产品插件依赖；唯一身份来自 capability descriptor。 */
export type PluginDependency = CapabilityDependency;

/**
 * 运行单元依赖描述（生产严格契约）。
 *
 * 运行单元可能跨 Window / Worker 装配，不能只凭 capability（能力名）
 * 猜测实际服务。因此这三个绑定字段都是必填，并在 Host 装配前再次做
 * 运行时校验，防止未经 TypeScript 检查的 JSON / JavaScript 绕过契约。
 */
/** 运行单元依赖；静态清单只保存 descriptor，不保存 parser/handler。 */
export type RuntimeUnitDependency = WebLoomRuntimeUnitDependency;

/** 公开契约保留真实能力和方法策略，钱包目录只保存可序列化的身份与来源。 */
export function runtimeUnit(
  contract: import("webloom-framework").PluginContract & Pick<RuntimeUnitDescriptor,
    "scopeKind" | "storage" | "storages" | "connect"> & { unitId: string; runtime: RuntimeKind },
  privateProvides?: readonly CapabilityDescriptor[],
): RuntimeUnitDescriptor {
  const { unitId, runtime, scopeKind, storage, storages, connect } = contract;
  return {
    id: unitId, runtime, scopeKind, storage, storages, connect,
    views: contract.views as RuntimeUnitDescriptor["views"], events: contract.events, resources: contract.resources,
    provides: [...contract.provides, ...(contract.events ?? []).map(eventApi), ...(contract.views ?? []).map(viewApi)],
    ...(privateProvides ? { privateProvides } : {}),
    dependencies: [
      ...contract.dependencies,
      ...(contract.resources?.length && !contract.dependencies.some(d => d.capability.id === RESOURCE_REGISTRY.id)
        ? [{ capability: RESOURCE_REGISTRY } as CapabilityDependency] : []),
    ].map(({ capability, ...metadata }) => ({
      capability: { kind: capability.kind, id: capability.id, version: capability.version },
      ...(metadata.source === "peer" ? { source: "peer" as const } : { sourceRuntime: metadata.sourceRuntime ?? runtime }),
      ...(metadata.reason !== undefined ? { reason: metadata.reason } : {}),
      ...(metadata.optional !== undefined ? { optional: metadata.optional } : {}),
      ...("methods" in metadata ? { methods: metadata.methods } : {}),
    })),
  };
}

/**
 * 为运行单元提供的 capability 生成精确契约版本表。
 * 提供能力和消费能力共用此函数，避免只改一侧造成契约校验失配。
 */
export function defineRuntimeUnitProvidedContracts(
  _capabilities: readonly Capability[],
): never {
  throw new Error("providedContracts was removed; put capability objects in unit.provides");
}

export interface StartupCapabilityErrorDetails {
  capability: string;
  providerPluginId?: string;
  providerState?: PluginStateKind;
  providerError?: string;
}

export interface StartupPluginErrorDetails {
  pluginId: string;
  capabilities: string[];
  state: PluginStateKind;
  error?: string;
}

/** 插件 setup 钩子可返回的清理函数。 */
export type PluginTeardown = () => void | Promise<void>;

/** 插件运行单元的无 React 装配入口。 */
export type PluginSetup = (
  ctx: PluginContext
) => void | Promise<void> | PluginTeardown | Promise<PluginTeardown>;

/**
 * 当前执行环境的运行实现注册表。
 *
 * `RuntimeUnitDescriptor` 只描述产品和运行单元，不携带可执行函数；Window、
 * Coordinator Worker 等装配层通过本注册表按 productId + unitId 取得入口。
 */
export interface RuntimeUnitImplementationRegistry {
  /** 返回当前环境中指定运行单元的 setup；未装配时返回 undefined。 */
  get(pluginId: string, unitId: string): PluginSetup | undefined;
}

/**
 * 一个插件产品可装配的运行单元描述。
 *
 * 简单插件不填写 `units`，Host 按历史 manifest 兼容为一个同名单元；
 * 多环境插件再显式拆分 Worker / Window / Connect 单元。
 */
export interface RuntimeUnitDescriptor extends Omit<
  WebLoomRuntimeUnitDescriptor<PluginBusinessContribution, KeymasterPluginConfig>,
  "dependencies" | "provides" | "permissions" | "contribution"
> {
  /** Keymaster 领域的 Scope 绑定类别；不进入 WebLoom Host。 */
  readonly views?: readonly import("webloom-framework").PublicPort<import("./page.js").PageUiLocation>[];
  readonly events?: import("webloom-framework").PluginContract["events"];
  readonly resources?: import("webloom-framework").PluginContract["resources"];
  readonly scopeKind?: KeymasterScopeKind;
  /** 本单元所需的 typed capability 依赖。 */
  readonly dependencies?: readonly RuntimeUnitDependency[];
  /** 本单元提供的静态 capability descriptor。 */
  readonly provides?: readonly CapabilityDescriptor[];
  /** 本单元的界面、菜单和首页贡献。 */
  readonly business?: PluginBusinessContribution;
  /** 本单元申请的权限。 */
  readonly permissions?: readonly PluginPermission[];
  /** 本单元的存储声明。 */
  readonly storage?: PluginStorageDeclaration;
  /** 同一单元需要多个 purpose/scope 时使用的命名声明。 */
  readonly storages?: readonly PluginStorageDeclaration[];
  /** Explicit external Connect V1 methods; internal capabilities are never published implicitly. */
  readonly connect?: { readonly providerMethods: readonly (ProtocolMethod | import("keymaster-connect/protocol").ProtocolMethod)[] };
  /** 单元专属配置契约 / 部署默认值。 */
  readonly config?: KeymasterPluginConfig;
}

/**
 * 插件清单：通用静态字段来自 WebLoom，Keymaster 只补充产品领域字段。
 * setup 不属于清单，运行实现必须通过 RuntimeUnitImplementationRegistry 注入。
 */
export interface PluginManifest extends Omit<
  KeymasterWebLoomManifest,
  "contribution" | "units"
> {

  /**
   * 中央存储 V1 声明。内置模块可按 purpose 使用 owner 或 bucket 作用域；
   * bucket 作用域只能由平台或已发布的内置模块绑定；
   * 显式运行单元必须将完整 module/purpose/scope/authority/model 声明放入 unit.storage。
   */
  storage?: PluginStorageDeclaration;
  /** 无显式 units 的插件可声明多个命名存储。 */
  storages?: readonly PluginStorageDeclaration[];
  /**
   * 显式配置面（施工单 2026-07-08 001 硬切换；仅无 units 的兼容插件）。
   *
   * 设计缘由：
   *   - 装配层（`src/bootstrapPlugins.ts`）按依赖顺序对每个
   *     plugin 注入一份强类型配置真值；
   *   - 插件自己的 `setup` 通过 `ctx.config` 直接读；
   *   - **不**走 `globalThis.__XXX__` 隐式注入路径；
   *   - **不**走运行时编辑器（本次硬切换明确不做）；
   *   - 缺省 `{}`：插件必须对每个字段做"缺值时降级到无害空态"处理。
   *
   * 用途示例：
   *   - 任何"装配层硬编码的部署侧真值"都走这里。
   */
  config?: KeymasterPluginConfig;
  /** 多运行环境插件的静态单元描述。 */
  units?: readonly RuntimeUnitDescriptor[];
  /**
   * 可选：插件的 i18n 资源。
   * 设计缘由：插件 setup 中可能引用自己的 i18n key 注册 route / menu / settings。
   * 资源必须在 setup 之前可用，否则 plugin manifest 内的硬切换文案会回退到 fallback。
   * runtime 在 host 创建时拿到 i18n service 并在 register(plugin) 流程中
   * 优先注册 plugin.i18n 资源，再执行 setup。
   *
   * 注意：i18n service 自身作为内置 capability 暴露在
   * `I18N_SERVICE_CAPABILITY`，需要运行时翻译的插件可以显式消费它。
   */
  i18n?: I18nPluginResources;
}

/** 框架运行状态。 */
export type PluginStateKind =
  | "registered"
  | "starting"
  | "stopping"
  | "enabled"
  | "failed"
  | "blocked"
  | "cleanup-pending"
  /** 远程运行单元没有可用快照；未知不能伪装成 blocked。 */
  | "unknown";

/** host.state(pluginId) 返回的状态对象。 */
export interface PluginState {
  id: string;
  kind: PluginStateKind;
  /** 设计 6.1 的稳定状态；不把用户意图和运行状态混为一个布尔值。 */
  lifecycleState?: WebLoomPluginState["lifecycleState"];
  /** teardown 抛错时填入的最近错误信息。 */
  error?: string;
  /** 当前运行实例标识；disabled/blocked 时为空。 */
  instanceId?: string;
  /** 当前运行单元标识；历史单元缺省时等于插件 id。 */
  unitId?: string;
  /** 当前阻塞或清理原因（中文 UI 可据此映射）。 */
  blockedBy?: string[];
  /** 最近一次结构化清理结果。 */
  cleanup?: LifecycleDisposeResult;
  /** 当前产品下各运行单元的独立状态；旧简单插件只包含一个单元。 */
  units?: readonly PluginUnitState[];
}

/** 运行单元状态；唯一键是 productId + unitId + instanceId。 */
export interface PluginUnitState {
  /** 所属产品标识。 */
  pluginId: string;
  /** 稳定运行单元标识。 */
  unitId: string;
  /** 运行环境。 */
  runtime: RuntimeKind;
  /** 当前运行实例；未运行时为空。 */
  instanceId?: string;
  /** 单元自身生命周期状态。 */
  kind: PluginStateKind;
  /** 单元的阻塞或失败原因。 */
  error?: string;
  /** 单元清理结果。 */
  cleanup?: LifecycleDisposeResult;
}

/** 插件依赖图中"被谁依赖"查询的条目。 */
export interface PluginReverseDep {
  /** 反向依赖者 id。 */
  pluginId: string;
  /** 反向依赖者当前是否 enabled。 */
  running: boolean;
  /** 触发依赖的 capability 列表（被本插件 provides 的子集）。 */
  capabilities: string[];
}

/** 插件依赖图快照。 */
export interface PluginGraph {
  /** 已知 manifest id 列表。 */
  plugins: string[];
  /** 插件 -> 它依赖的 capability 列表。 */
  dependencies: Record<string, string[]>;
  /** 插件 -> 仅用于局部能力的可选依赖；缺失不阻断主体。 */
  optionalDependencies?: Record<string, string[]>;
  /** 插件 -> 它声明提供的 capability 列表（产品与运行单元合并）。 */
  provides: Record<string, string[]>;
  /** 插件 -> 反向依赖它的启用中插件。 */
  reverse: Record<string, PluginReverseDep[]>;
  /** capability -> 声明提供者；用于重复提供诊断。 */
  providers?: Record<string, string[]>;
  /** 插件 -> 精确依赖描述；保留版本、来源环境和作用域，不只保留 capability 名。 */
  dependencyDetails?: Record<string, PluginDependency[]>;
  /** 装配前发现的硬依赖环；每一项是插件 id 路径。 */
  cycles?: string[][];
  /** 按 productId/unitId 编索引的已选运行单元图；未选环境不会出现在这里。 */
  units?: Record<string, PluginUnitGraph>;
}

/** 运行单元依赖图节点；用于避免把未部署的 Worker/Window 单元当成能力提供者。 */
export interface PluginUnitGraph {
  /** 所属产品标识。 */
  pluginId: string;
  /** 稳定运行单元标识。 */
  unitId: string;
  /** 运行环境。 */
  runtime: RuntimeKind;
  /** 本单元依赖的 capability。 */
  dependencies: string[];
  /** 本单元依赖的精确契约描述。 */
  dependencyDetails?: RuntimeUnitDependency[];
  /** 本单元实际提供的 capability。 */
  provides: string[];
  /** 本单元对外 capability 的精确契约版本。 */
  providedContracts?: Record<string, string>;
}

/** 通用订阅回调（host version / state 变化时调用）。 */
export type HostListener = (snapshot: { version: number }) => void;
