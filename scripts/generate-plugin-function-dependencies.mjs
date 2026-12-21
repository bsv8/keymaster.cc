// 从能力类型和实际调用点提取函数依赖；生成物只包含静态事实，不加载插件实现。
// 同一份扫描结果派生两个产物：
//   - contracts 的完整公开函数目录（PUBLIC_FUNCTION_CATALOG，含无人调用的公开方法）；
//   - plugin-page 的跨插件调用记录（PLUGIN_FUNCTION_CALLS，供插件依赖图正反向查询）。
import ts from "typescript";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, relative } from "node:path";
const root = process.cwd();
const definitions = readFileSync(resolve(root, "packages/contracts/src/generated/pluginDefinitions.ts"), "utf8");
const catalog = JSON.parse(definitions.slice(definitions.indexOf("["), definitions.lastIndexOf("]") + 1));
function sources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (["node_modules", "dist", "generated", "testSupport", "testing", "testFixtures", "behaviorFixtures"].includes(entry.name)) return [];
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? sources(path) : /\.tsx?$/.test(path) && !/\.(test|spec|typecheck|testSupport)\./.test(path) ? [path] : [];
  });
}
const paths = sources(resolve(root, "packages"));
const config = ts.readConfigFile(resolve(root, "tsconfig.base.json"), ts.sys.readFile);
const options = ts.parseJsonConfigFileContent(config.config, ts.sys, root).options;
const program = ts.createProgram(paths, options);
const checker = program.getTypeChecker();
const methodCapabilities = new Map();
const capKey = cap => `${cap.kind}:${cap.id}@${cap.version}`;
const descriptors = new Map(catalog.flatMap(plugin => plugin.units.flatMap(unit => [...(unit.provides ?? []), ...(unit.privateProvides ?? []), ...(unit.dependencies ?? []).map(dep => dep.capability)])).map(cap => [capKey(cap), cap]));
// 公开方法元数据：capKey -> method(全名) -> {description?, parameters, returnType, declarationFile, declarationLine}
const methodMeta = new Map();
// 能力级与方法级 allow 策略：capKey -> {allow?, methods: Map<method, string[]>}
const capabilityPolicies = new Map();
function declarationKey(declaration) { return declaration.getSourceFile().fileName + ":" + declaration.pos; }
function typeToString(type) {
  try {
    const text = checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation);
    return text.length > 500 ? text.slice(0, 497) + "..." : text;
  } catch { return "unknown"; }
}
function documentationOf(symbol, declaration) {
  const parts = symbol.documentationComment;
  if (Array.isArray(parts) && parts.length > 0) {
    const text = parts.map(part => part.text ?? "").join("").trim();
    if (text) return text;
  }
  try {
    const comments = ts.getJSDocCommentsAndTags(declaration);
    const texts = [];
    for (const comment of comments) {
      const value = comment.comment;
      if (typeof value === "string") texts.push(value);
      else if (Array.isArray(value)) for (const part of value) if (part.text) texts.push(part.text);
    }
    return texts.join("").trim();
  } catch { return ""; }
}
function recordMeta(capability, method, property, propertyType, declaration) {
  const key = capKey(capability);
  let byMethod = methodMeta.get(key);
  if (!byMethod) { byMethod = new Map(); methodMeta.set(key, byMethod); }
  if (byMethod.has(method)) return;
  const signatures = propertyType.getCallSignatures();
  const signature = signatures[0];
  const parameters = signature ? signature.parameters.map(parameter => ({
    name: parameter.name,
    type: typeToString(checker.getTypeOfSymbolAtLocation(parameter, declaration)),
  })) : [];
  const sourceFile = declaration.getSourceFile();
  const line = sourceFile.getLineAndCharacterOfPosition(declaration.getStart(sourceFile)).line + 1;
  const description = documentationOf(property, declaration);
  byMethod.set(method, {
    ...(description ? { description } : {}),
    parameters,
    returnType: signature ? typeToString(checker.getReturnTypeOfSignature(signature)) : "unknown",
    declarationFile: relative(root, sourceFile.fileName),
    declarationLine: line,
  });
}
function stringArrayOf(node) {
  if (!node || !ts.isArrayLiteralExpression(node)) return undefined;
  const values = [];
  for (const element of node.elements) {
    if (!ts.isStringLiteral(element)) return undefined;
    values.push(element.text);
  }
  return values;
}
function registerMethods(type, capability, prefix = "", depth = 0, visited = new Set()) {
  if (depth > 3 || visited.has(type)) return;
  const nextVisited = new Set(visited).add(type);
  if (type.isUnionOrIntersection()) { for (const part of type.types) registerMethods(part, capability, prefix, depth, nextVisited); return; }
  for (const property of type.getProperties()) {
    const declaration = property.valueDeclaration ?? property.declarations?.[0];
    if (!declaration) continue;
    const propertyType = checker.getTypeOfSymbolAtLocation(property, declaration);
    const signatures = propertyType.getCallSignatures();
    const method = prefix + property.name;
    if (signatures.length) {
      recordMeta(capability, method, property, propertyType, declaration);
      for (const target of property.declarations ?? []) {
        if (target.getSourceFile().fileName.includes("node_modules")) continue;
        const key = declarationKey(target);
        const entries = methodCapabilities.get(key) ?? [];
        if (!entries.some(entry => entry.key === capKey(capability) && entry.method === method)) entries.push({ key: capKey(capability), method, capability });
        methodCapabilities.set(key, entries);
      }
      // 受限工厂 / Scope 绑定返回的操作面也归此能力，停止于业务调用返回值。
      if (/^(bind|open|borrow|create)/.test(property.name)) for (const signature of signatures) registerMethods(checker.getReturnTypeOfSignature(signature), capability, method + ".", depth + 1, nextVisited);
    } else if (["view", "reader", "client"].includes(property.name)) registerMethods(propertyType, capability, prefix + property.name + ".", depth + 1, nextVisited);
  }
}
for (const file of program.getSourceFiles()) {
  if (!paths.includes(file.fileName)) continue;
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["defineCapability", "defineApi"].includes(node.expression.text) && node.typeArguments?.[0] && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
      const fields = node.expression.text === "defineApi" ? { kind: "local" } : {};
      const policy = { methods: new Map() };
      for (const property of node.arguments[0].properties) if (ts.isPropertyAssignment(property) && ["id", "kind", "version"].includes(property.name.getText(file))) {
        const type = checker.getTypeAtLocation(property.initializer);
        if (type.isStringLiteral()) fields[property.name.getText(file)] = type.value;
      }
      for (const property of node.arguments[0].properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const name = property.name.getText(file);
        if (name === "allow") {
          const allow = stringArrayOf(property.initializer);
          if (allow) policy.allow = allow;
        } else if (name === "methods" && ts.isObjectLiteralExpression(property.initializer)) {
          for (const entry of property.initializer.properties) {
            if (!ts.isPropertyAssignment(entry) || !ts.isObjectLiteralExpression(entry.initializer)) continue;
            for (const rule of entry.initializer.properties) {
              if (ts.isPropertyAssignment(rule) && rule.name.getText(file) === "allow") {
                const allow = stringArrayOf(rule.initializer);
                if (allow) policy.methods.set(entry.name.getText(file), allow);
              }
            }
          }
        }
      }
      const capability = descriptors.get(capKey(fields));
      if (capability) {
        const key = capKey(capability);
        const existing = capabilityPolicies.get(key) ?? { methods: new Map() };
        if (policy.allow && !existing.allow) existing.allow = policy.allow;
        for (const [method, allow] of policy.methods) if (!existing.methods.has(method)) existing.methods.set(method, allow);
        capabilityPolicies.set(key, existing);
      }
      // 公开目录覆盖 local 与 rpc 能力；stream 能力没有可枚举的普通方法面。
      if (capability && (capability.kind === "local" || capability.kind === "rpc")) registerMethods(checker.getTypeFromTypeNode(node.typeArguments[0]), capability);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}
const packageCatalog = new Map(catalog.map(plugin => [plugin.id === "apps" ? "plugin-market" : plugin.id === "protocol" ? "plugin-connect" : "plugin-" + plugin.id, plugin]));
const bitfsFiles = /^packages\/plugin-msfile\/src\/(?:bitfs\/|bitfsLane\.ts$|MsFile(?:DemandsPage|FundingPoolsTable|PurchasePanel|PurchasesPage)\.tsx$)/u;
// 显示名已统一为 Market/Connect，但 pluginId 仍保留 apps/protocol（A 方案硬切换，不迁移存储）。
// 目录已随包名改为 plugin-market/plugin-connect，这里显式映射持久身份到新目录。
// 两个产品目录沿用其领域包名。
function caller(node, file) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) {
      if (parent.name) return parent.name.getText(file);
      if (ts.isVariableDeclaration(parent.parent) && ts.isIdentifier(parent.parent.name)) return parent.parent.name.text;
      if (ts.isPropertyAssignment(parent.parent)) return parent.parent.name.getText(file);
    }
  }
  return "module";
}
const calls = [];
for (const path of paths) {
  const sourcePath = relative(root, path);
  const packageName = bitfsFiles.test(sourcePath) ? "plugin-bitfs" : sourcePath.split("/")[1];
  const plugin = packageCatalog.get(packageName);
  if (!plugin) continue;
  const file = program.getSourceFile(path);
  // getSourceFile 在文件未被载入 program 时返回 undefined（例如并发写入
  // .tsbuildinfo 时的瞬时状态）。跳过该文件而不是让整个门禁崩在一句
  // "Cannot read properties of undefined" 上：跳过会少一条调用点，
  // 崩溃则让所有依赖方都拿不到结果。
  if (file === undefined) {
    console.warn(`[plugin-dependencies] 跳过未被 program 载入的文件：${relative(root, path)}`);
    continue;
  }
  const declared = new Set(plugin.units.flatMap(unit => [...(unit.dependencies ?? []).map(dep => capKey(dep.capability)), ...(unit.provides ?? []).map(capKey), ...(unit.privateProvides ?? []).map(capKey)]));
  function inspect(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const symbol = checker.getSymbolAtLocation(node.expression.name);
      const matches = (symbol?.declarations ?? []).flatMap(declaration => methodCapabilities.get(declarationKey(declaration)) ?? []).filter(match => declared.has(match.key));
      for (const match of matches) {
        const consumingUnits = plugin.units.filter(unit => (unit.dependencies ?? []).some(dep => capKey(dep.capability) === match.key));
        const providers = catalog.flatMap(product => product.units.filter(unit => [...(unit.provides ?? []), ...(unit.privateProvides ?? [])].some(cap => capKey(cap) === match.key) && consumingUnits.some(consumer => (consumer.dependencies ?? []).some(dep => capKey(dep.capability) === match.key && (dep.source === "peer" ? unit.runtime !== consumer.runtime : unit.runtime === (dep.sourceRuntime ?? consumer.runtime))))).map(unit => ({ pluginId: product.id, unitId: unit.id, runtime: unit.runtime })));
        // 不把插件自己的内部调用当成跨插件依赖。
        for (const provider of providers.filter(provider => provider.pluginId !== plugin.id)) calls.push({ consumer: plugin.id, provider: provider.pluginId, providerUnit: provider.unitId, runtime: provider.runtime, capability: match.capability.id, method: node.expression.name.text, caller: caller(node, file), file: relative(root, path), line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
      }
    }
    ts.forEachChild(node, inspect);
  }
  inspect(file);
}
const unique = [...new Map(calls.map(call => [JSON.stringify(call), call])).values()].sort((a, b) => a.consumer.localeCompare(b.consumer) || a.provider.localeCompare(b.provider) || a.file.localeCompare(b.file) || a.line - b.line || a.method.localeCompare(b.method));
// --- 公开函数目录：以公开 provides 为条目来源，无人调用的方法同样保留；调用记录只关联公开能力。 ---
function providerMatches(dep, consumerRuntime, providerRuntime) {
  return dep.source === "peer" ? providerRuntime !== consumerRuntime : providerRuntime === (dep.sourceRuntime ?? consumerRuntime);
}
const callsByProvider = new Map();
for (const call of unique) {
  const key = `${call.providerUnit}\n${call.capability}\n${call.method}`;
  const list = callsByProvider.get(key) ?? [];
  list.push(call);
  callsByProvider.set(key, list);
}
const publicEntries = [];
for (const plugin of catalog) {
  for (const unit of plugin.units) {
    for (const capability of unit.provides ?? []) {
      const key = capKey(capability);
      const byMethod = methodMeta.get(key);
      if (!byMethod) continue;
      const policy = capabilityPolicies.get(key);
      for (const method of [...byMethod.keys()].sort()) {
        const meta = byMethod.get(method);
        const leaf = method.split(".").pop();
        const consumers = [];
        for (const consumerPlugin of catalog) {
          for (const consumerUnit of consumerPlugin.units) {
            for (const dep of consumerUnit.dependencies ?? []) {
              if (capKey(dep.capability) !== key) continue;
              if (!providerMatches(dep, consumerUnit.runtime, unit.runtime)) continue;
              consumers.push({
                pluginId: consumerPlugin.id,
                unitId: consumerUnit.id,
                ...(Array.isArray(dep.methods) ? { methods: dep.methods } : {}),
                ...(dep.optional ? { optional: true } : {}),
              });
            }
          }
        }
        consumers.sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.unitId.localeCompare(b.unitId));
        const methodAllow = policy?.methods.get(method) ?? policy?.methods.get(method.split(".")[0]);
        publicEntries.push({
          pluginId: plugin.id,
          unitId: unit.id,
          runtime: unit.runtime,
          capabilityKind: capability.kind,
          capabilityId: capability.id,
          capabilityVersion: capability.version,
          method,
          ...(meta.description ? { description: meta.description } : {}),
          parameters: meta.parameters,
          returnType: meta.returnType,
          declarationFile: meta.declarationFile,
          declarationLine: meta.declarationLine,
          ...(methodAllow ? { allow: methodAllow } : {}),
          ...(policy?.allow ? { capabilityAllow: policy.allow } : {}),
          calls: callsByProvider.get(`${unit.id}\n${capability.id}\n${leaf}`) ?? [],
          consumers,
        });
      }
    }
  }
}
publicEntries.sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.unitId.localeCompare(b.unitId) || a.capabilityId.localeCompare(b.capabilityId) || a.method.localeCompare(b.method));
const output = '// Generated by scripts/generate-plugin-function-dependencies.mjs; do not edit.\nexport const PLUGIN_FUNCTION_CALLS = ' + '[\n' + unique.map(call => '  ' + JSON.stringify(call)).join(',\n') + '\n]' + ' as const;\n';
const catalogHeader = `// Generated by scripts/generate-plugin-function-dependencies.mjs; do not edit.
/** 静态调用点：与 PLUGIN_FUNCTION_CALLS 同一生成来源。 */
export interface PublicFunctionCallSite {
  readonly consumer: string; readonly provider: string; readonly providerUnit: string;
  readonly runtime: string; readonly capability: string; readonly method: string;
  readonly caller: string; readonly file: string; readonly line: number;
}
/** 静态声明依赖该能力的消费单元；methods 缺省表示未按方法收窄。 */
export interface PublicFunctionConsumer {
  readonly pluginId: string; readonly unitId: string;
  readonly methods?: readonly string[]; readonly optional?: boolean;
}
export interface PublicFunctionParameter { readonly name: string; readonly type: string }
/**
 * 一份公开函数目录条目。calls 允许为空（尚无人调用的公开方法仍保留）；
 * 本目录只收录公开 provides，私有能力仅保留在插件总图的依赖展示中。
 */
export interface PublicFunctionCatalogEntry {
  readonly pluginId: string; readonly unitId: string; readonly runtime: string;
  readonly capabilityKind: string; readonly capabilityId: string; readonly capabilityVersion: string;
  readonly method: string; readonly description?: string;
  readonly parameters: readonly PublicFunctionParameter[]; readonly returnType: string;
  readonly declarationFile: string; readonly declarationLine: number;
  readonly allow?: readonly string[]; readonly capabilityAllow?: readonly string[];
  readonly calls: readonly PublicFunctionCallSite[];
  readonly consumers: readonly PublicFunctionConsumer[];
}
export const PUBLIC_FUNCTION_CATALOG: readonly PublicFunctionCatalogEntry[] = `;
const catalogOutput = catalogHeader + '[\n' + publicEntries.map(entry => '  ' + JSON.stringify(entry)).join(',\n') + '\n];\n';
const target = resolve(root, "packages/plugin-page/src/settings/generated/functionDependencies.ts");
const catalogTarget = resolve(root, "packages/contracts/src/generated/publicFunctionCatalog.ts");
if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== output) throw new Error("Plugin function dependencies are stale; run pnpm generate:plugin-dependencies");
  if (readFileSync(catalogTarget, "utf8") !== catalogOutput) throw new Error("Public function catalog is stale; run pnpm generate:plugin-dependencies");
} else {
  writeFileSync(target, output);
  writeFileSync(catalogTarget, catalogOutput);
}
console.log(`Plugin function dependencies ${process.argv.includes("--check") ? "verified" : "generated"}: ${unique.length} call sites, ${publicEntries.length} public functions.`);
