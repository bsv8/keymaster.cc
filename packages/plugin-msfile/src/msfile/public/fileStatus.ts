export interface FileStatus {
  status: import("@keymaster/contracts").MsFileServiceStatus;
  globalSettings: import("@keymaster/contracts").MsFileGlobalPriceSettings | null;
  supplierGeneration: number;
  mediaBlockReadConcurrency: number;
  globalSeedReadConcurrency: number;
  globalBlockReadConcurrency: number;
  globalStatConcurrency: number;
  approvals: import("@keymaster/contracts").MsFilePendingApprovalView[];
  error?: { code: string; message: string };
}
