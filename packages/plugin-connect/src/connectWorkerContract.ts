import type { DomainServiceInput } from "./domain.js";
import { defineCapability } from "webloom-framework";
import type { ApplicationConnectionsSnapshot, ConnectAuthSnapshot, ConnectCommandFeedState, ApplicationOpenMode, LaunchAppViewInput, LaunchRecordView, ProtocolMethod, ConnectedAiTool } from "@keymaster/contracts";
import type { SandboxLoaderConfig } from "keymaster-connect/sandbox";
import type { AppDirectorySnapshot } from "./catalog.js";
export type ConnectWorkerCommand =
 | { type: "snapshot" }
 | { type: "register-opener"; sourceId: string }
 | { type: "message"; sourceId: string; origin: string; data: unknown; userActivation?: { isActive: boolean } | null }
 | { type: "sandbox-launch"; input: { manifestBytes?: Uint8Array; manifestSeedHashHex?: string } }
 | { type: "sandbox-register"; sourceId: string; instanceId: string }
 | { type: "sandbox-file-ack"; instanceId: string; seedHashHex: string }
 | { type: "sandbox-assembled"; instanceId: string; sourceId: string }
 | { type: "sandbox-business-attached"; instanceId: string; sourceId: string }
 | { type: "sandbox-entry-loaded"; instanceId: string }
 | { type: "sandbox-entry-error"; instanceId: string; message: string }
 | { type: "sandbox-port-message"; sourceId: string; instanceId: string; data: unknown; userActivation?: { isActive: boolean } | null }
 | { type: "sandbox-abort"; instanceId: string }
 | { type: "launcher-remove"; key: string }
 | { type: "close-source"; sourceId: string }
 | { type: "launch"; sourceId: string; input: LaunchAppViewInput }
 | { type: "decide"; connectionId: string; recordId: string; decision: "approve" | "reject" | "login"; expectedPhase: import("@keymaster/contracts").ProtocolCommandPhase; approval?: import("@keymaster/contracts").ConnectApprovalDecision; approvalRevision?: number; settingsRevision?: number; globalRevision?: number; planDigest?: string }
  | { type: "authorization-settings"; key: string }
  | { type: "authorization-update"; key: string; patch: { singleLimitSats?: string | null; cumulativeLimitSats?: string | null; autoApproveDataPublication?: boolean | null; permanentIntentSignEnabled?: boolean } }
  | { type: "authorization-reset"; key: string }
  | { type: "global-budget" }
  | { type: "global-budget-update"; patch: { singleLimitSats?: string; cumulativeLimitSats?: string; autoApproveDataPublication?: boolean } }
  | { type: "global-budget-reset" }
 | { type: "disconnect"; key: string }
 | { type: "focus"; connectionId: string }
 | { type: "activity-sessions"; key: string; cursor?: string; limit?: number }
 | { type: "activity-operations"; key: string; sessionId: string; cursor?: string; limit?: number }
 | { type: "activity-operation"; key: string; operationId: string }
 | { type: "opening"; mode: ApplicationOpenMode }
 | { type: "opening-reset" }
 | { type: "list" }
 | { type: "favorite"; key: string }
 | { type: "select"; key: string; selection: { url?: string; indexseedhashhex?: string } }
 | { type: "delete-app"; key: string }
 | { type: "domain-list" }
 | { type: "domain-add"; service: DomainServiceInput }
 | { type: "domain-edit"; service: DomainServiceInput }
 | { type: "domain-remove"; id: string }
 | { type: "ai-invoke"; id: string; args: unknown };
export interface WorkerConnectionView {
 id: string; applicationKey: string; createdAt: number; closedAt?: number;
 launchUrl?: string; expectedAppPublicKeyHex?: string;
 feed: ConnectCommandFeedState; auth: ConnectAuthSnapshot | null; deadlines: Record<string, number | null>;
}
/** 快照去重：仅更新的修订号才应用；同修订普通查询不得重复通知订阅者。 */
export function shouldApplyWorkerSnapshot(currentRevision: number, nextRevision: number): boolean {
  return nextRevision > currentRevision;
}

export interface ConnectWorkerSnapshot {
 revision: number;
 applications: Omit<ApplicationConnectionsSnapshot, "connections"> & { connections: WorkerConnectionView[] };
 directory: AppDirectorySnapshot;
 opening: ApplicationOpenMode | null;
 tools: readonly ConnectedAiTool[];
 /** 启动器卡片（已验证成功使用记录的投影，按频次/最近时间排序）。 */
 launchRecords: readonly LaunchRecordView[];
}
export type ConnectWorkerEvent = { type: "state"; snapshot: ConnectWorkerSnapshot }
 | { type: "post"; sourceId: string; origin: string; message: unknown }
 | { type: "view"; sourceId: string; action: "navigate" | "focus" | "close"; url?: string }
 | { type: "sandbox-open"; instanceId: string; title: string; aud: string; cfg: SandboxLoaderConfig }
 | { type: "sandbox-start"; sourceId: string; instanceId: string }
 | { type: "sandbox-file"; sourceId: string; instanceId: string; seedHashHex: string; mime: string; bytes: ArrayBuffer }
 | { type: "sandbox-close"; sourceId: string; instanceId: string };
export interface ConnectWorkerResponse { snapshot: ConnectWorkerSnapshot; value?: unknown }
function command(value: unknown): ConnectWorkerCommand {
 if (!value || typeof value !== "object" || typeof (value as {type?:unknown}).type !== "string") throw new TypeError("Invalid Connect command");
 return structuredClone(value) as ConnectWorkerCommand;
}
export const CONNECT_PRIVATE_COMMAND = defineCapability<ConnectWorkerCommand, ConnectWorkerResponse>({ kind: "rpc", id: "connect.private.command", version: "1", request: { parse: command }, response: { parse: value => value as ConnectWorkerResponse } });
export const CONNECT_PRIVATE_EVENTS = defineCapability<Record<string, never>, ConnectWorkerEvent>({ kind: "stream", id: "connect.private.events", version: "1", request: { parse: () => ({}) }, item: { parse: value => value as ConnectWorkerEvent } });
