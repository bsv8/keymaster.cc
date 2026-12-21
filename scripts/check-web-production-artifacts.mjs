import { promises as fs } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const distDirectory = resolve("dist");
const forbiddenMarkers = [
  "__windowP2pExecutorSpike",
  "msfile-spike-test-password",
  "msfileSpike",
  "__msfileProductionE2E",
  "__lifecycleProductionE2E",
  "msfile-production-e2e-password",
  "lifecycle-production-e2e-password",
  // Dev-only JS debug executor must be eliminated at build time from every
  // production bundle (main, async chunks and workers alike).
  "eval.request",
  "eval.result",
  "installDevLogDebugExecutor",
  "installDevLogDebugSession",
  "capabilityObjectResolver",
  "devLogKind",
  "debug-settings-page",
  "no public function",
  "$km.list",
  "$km.describe",
  "serializeEvalValue",
  "executeDevLogSnippet",
];

async function listFiles(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(path));
    else files.push(path);
  }
  return files;
}

try {
  const allFiles = await listFiles(distDirectory);
  const release = JSON.parse(await fs.readFile(join(distDirectory, "release.json"), "utf8"));
  const expectedBuildId = process.env.VITE_KEYMASTER_BUILD_ID;
  if (!/^[a-f0-9]{32}$/u.test(release.releaseId) || typeof release.protocolVersion !== "string"
    || (expectedBuildId && release.buildId !== expectedBuildId)) {
    throw new Error("发布清单缺少有效的发布 ID、协议版本或源码 Build ID");
  }
  const html = await fs.readFile(join(distDirectory, "index.html"), "utf8");
  const worker = allFiles.find(path => /^keymasterSessionCoordinator\.worker-.*\.js$/u.test(basename(path)));
  if (!html.includes(release.releaseId) || !worker || !(await fs.readFile(worker, "utf8")).includes(release.releaseId)) {
    throw new Error("页面、Coordinator Worker 与发布清单的 releaseId 不一致");
  }
  const sourceAssets = allFiles.filter(path => /\.(?:ts|tsx)$/u.test(path));
  if (sourceAssets.length) throw new Error(`生产产物包含未编译 TypeScript：${sourceAssets.map(path => relative(distDirectory, path)).join(", ")}`);
  const files = allFiles.filter((path) => /\.(?:html|js|mjs|css)$/u.test(path));
  const matches = [];
  for (const path of files) {
    const content = await fs.readFile(path, "utf8");
    for (const marker of forbiddenMarkers) {
      if (content.includes(marker)) matches.push(`${relative(process.cwd(), path)} contains ${marker}`);
    }
  }
  if (matches.length > 0) {
    console.error("普通生产包包含测试控制器或调试执行器标识：");
    for (const match of matches) console.error(`- ${match}`);
    process.exitCode = 1;
  } else {
    console.log(`生产产物扫描通过：${files.length} 个 HTML/JS/CSS 文件未包含测试控制器与调试执行器。`);
  }
} catch (error) {
  console.error(`无法扫描 ${distDirectory}：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
