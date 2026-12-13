import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";

export const resourcePorts = {
  applications: definePort<C.ApplicationConnectionsSnapshot>("connect.applications", "应用连接列表"),
  approvals: definePort<{approvals:C.MsFilePendingApprovalView[]}>("connect.msfile-approvals", "文件审批列表"),
} as const;
