import { assemblePlugin, bindApi } from "webloom-framework";
import contract from "../public/worker.js";
import {
  STORAGE_FILE_CLIENTS_CAPABILITY,
  COORDINATOR_OWNER_STORAGE_RPC_CAPABILITY,
} from "@keymaster/contracts";
import type { LocalServiceOf, RpcHandler } from "webloom-framework";
import { STORAGE_PRIVATE_BROWSE_CAPABILITY, projectStorageBrowseResponse, type StorageBrowsePrivateCommand } from "../assembly.js";

export default function createStorageWorkerPlugin(ports: {
  files: LocalServiceOf<typeof STORAGE_FILE_CLIENTS_CAPABILITY>;
  owner: RpcHandler<typeof COORDINATOR_OWNER_STORAGE_RPC_CAPABILITY>;
  authorize(call: import("webloom-framework").HandlerCallContext): string;
  browse(request: StorageBrowsePrivateCommand, peerId: string, signal: AbortSignal): Promise<import("@keymaster/contracts").CoordinatorResponse>;
  browseSessions: { revokeAll(): void };
}) {
  return assemblePlugin(contract, "shared-worker", context => {
      context.scope.onRevoke(() => ports.browseSessions.revokeAll());
      context.handlePrivate(STORAGE_PRIVATE_BROWSE_CAPABILITY, async (request, call) => {
        const peerId = ports.authorize(call);
        const response = await ports.browse({ ...request, clientId: peerId, requestId: call.operationId ?? crypto.randomUUID() }, peerId, call.signal);
        const { requestId: _requestId, ...result } = response;
        return projectStorageBrowseResponse(request, result);
      });
      return [
        bindApi(STORAGE_FILE_CLIENTS_CAPABILITY, ports.files),
        bindApi(COORDINATOR_OWNER_STORAGE_RPC_CAPABILITY, ports.owner),
      ];
    }, [STORAGE_PRIVATE_BROWSE_CAPABILITY]);
}
