import type {AppDisplay} from "./appDisplay.js";
import type { ApplicationOpenMode } from "./page.js";
import type { ProtocolCommandRecord, ProtocolMethod, ConnectService } from "./protocol.js";

/** Application is the management root; live connections are child instances, not permission owners. */
export interface ConnectedApplication {
  publication?: import("./appSources.js").AppSourceEntry;
  /** 宿主实际启动并完成身份验证的完整 URL；普通来源自报不能设置。 */
  verifiedUrl?: string;
  display?:AppDisplay;
  key: string;
  origin: string;
  name: string;
  updatedAt: number;
}
export interface ApplicationConnection {
  id: string;
  applicationKey: string;
  createdAt: number;
  closedAt?: number;
  /** Wallet-internal authority already bound to this connection; never sent through Connect. */
  service: ConnectService;
}
export interface ApplicationConnectionEvent {
  id: string;
  applicationKey: string;
  at: number;
  kind: "connected" | "disconnected" | "permission-granted" | "permission-revoked";
  connectionId?: string;
  method?: ProtocolMethod;
}
export interface ApplicationConnectionsSnapshot {
  applications: ConnectedApplication[];
  connections: ApplicationConnection[];
  commands: ProtocolCommandRecord[];
  events: ApplicationConnectionEvent[];
  historyAvailable: boolean;
  error?: string;
}
export interface ApplicationConnections {
  acceptOpener(source: Window | null): void;
  applicationOpenMode(): ApplicationOpenMode;
  setApplicationOpenMode(mode: ApplicationOpenMode): Promise<void>;
  resetApplicationOpenMode(): Promise<void>;
  snapshot(): ApplicationConnectionsSnapshot;
  subscribe(listener: () => void): () => void;
  permissions(key: string): Promise<ProtocolMethod[]>;
  revokePermission(key: string, method: ProtocolMethod): Promise<void>;
  disconnect(applicationKey: string): Promise<void>;
  focus(id: string): void;
}
