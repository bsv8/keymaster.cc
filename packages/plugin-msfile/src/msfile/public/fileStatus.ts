export interface FileStatus {
  status: import("@keymaster/contracts").MsFileServiceStatus;
  mediaBlockReadConcurrency: number;
  globalSeedReadConcurrency: number;
  globalBlockReadConcurrency: number;
  error?: { code: string; message: string };
}
