// packages/plugin-msfile/src/index.ts
// 页面侧公共出口。Worker 侧请使用 `@keymaster/plugin-msfile/coordinator`。

export { MsFileServiceProxy } from "./msfileServiceProxy.js";



export { MSFILE_BUCKET_SERVICE_CAPABILITY, createBrowserMsFileSeedSource, createMsFileBucketService, type MsFileBucketService,  } from "./msfileBucketService.js";
export { MsFileSeedStoreError, isMsFileSeedHashHex, isMsFileSeedStoreError, normalizeMsFileSeedMediaType, sanitizeMsFileSeedFileName, uploadToVolume, commitVerifiedToVolume, readVolumeSeed, verifyVolumeSeed, statVolumeSeed, recoverVolumeImports, type MsFileSeedEntry, type MsFileSeedMeta, type MsFileSeedReadResult, type MsFileSeedSource, type MsFileSeedStoreErrorCode, type MsFileSeedStoreProgress, type MsFileSeedUploadResult, type MsFileSeedVerifyResult,  } from "./storage/msfileSeedStore.js";
export { assembleMsFileBytes, assembleMsFileParts, createMsFileBlockPlan, extractMsFileReadBytes, FileAssemblyError, parseMsFileUint64, parseSeedBlockPlan, readMsFileBlocksWithWorkerPool, sanitizeMsFileFilename, validateMsFileBlockResponse,  } from "./fileAssembly.js";
export { createMsFileIsolatedHtmlBlobUrl, decodeMsFileUtf8, decideMsFileHomePreview, firstMsFileBytes, hasMsFilePreviewSignature, normalizeMsFileMediaType,  } from "./filePreviewPolicy.js";
export { MsFileServiceError, type MsFileServiceErrorCode } from "./msfileErrors.js";
