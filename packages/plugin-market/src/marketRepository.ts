import type { BorrowedModuleFileStore, BsvNetwork } from "@keymaster/contracts";
import { getMarketDefaults } from "@keymaster/contracts";
import type { MarketRepository, MarketStateDocument } from "./marketTypes.js";
function empty(network: BsvNetwork): MarketStateDocument {
  return {
    version: 1,
    markets: getMarketDefaults(network).defaultMarkets.map(m => ({ id: m.id, name: m.name, directoryUrl: m.directoryUrl, builtIn: m.builtIn })),
    applied: {}, pending: {}, sync: {}, journal: null,
  };
}
function isDocument(value: unknown): value is MarketStateDocument {
  if (!value || typeof value !== "object") return false;
  const doc = value as MarketStateDocument;
  return doc.version === 1
    && Array.isArray(doc.markets) && doc.markets.some(m => m?.builtIn) && doc.markets.filter(m => m?.builtIn).length === 1
    && !!doc.applied && typeof doc.applied === "object"
    && !!doc.pending && typeof doc.pending === "object"
    && !!doc.sync && typeof doc.sync === "object"
    && (doc.journal === null || !!doc.journal && typeof doc.journal === "object");
}
function conflict(): Error { return Object.assign(new Error("Market document revision conflict"), { code: "storage_conflict" }); }
/** Market 自有存储：market-state.json 整文件 CAS，与 Connect 目录隔离。缺省市场按显式网络查询。 */
export function openMarketRepository(store: BorrowedModuleFileStore, network: () => BsvNetwork): MarketRepository {
  const path = "market-state.json";
  let writeTail: Promise<void> = Promise.resolve();
  async function read() {
    const file = await store.get(path);
    if (!file) return null;
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
    if (data?.data && typeof data.data === "object") {
      const { customMarkets = [] } = data.data;
      if (!Array.isArray(customMarkets) || customMarkets.some(item => !item || item.builtIn)) throw new Error("Invalid custom markets");
      data.data.markets = [...empty(network()).markets, ...customMarkets];
      delete data.data.customMarkets;
    }
    if (!data || data.version !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 1 || !isDocument(data.data)) {
      throw new Error("Invalid Market document");
    }
    return { document: structuredClone(data.data) as MarketStateDocument, revision: data.revision as number, fileRevision: file.revision as string | undefined };
  }
  function update(change: (doc: MarketStateDocument) => void, options: { ifRevision?: number } = {}): Promise<number> {
    const operation = writeTail.then(async () => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const current = await read();
        // 无持久化记录时从网络显式缺省起步；setup 可能早于钱包就绪，首次写入时才查询网络。
        const base = current ? current.document : empty(network());
        if (options.ifRevision !== undefined && (!current || current.revision !== options.ifRevision)) throw conflict();
        change(base);
        const revision = (current?.revision ?? 0) + 1;
        const { markets, ...business } = base;
        const customMarkets = markets.filter(item => !item.builtIn);
        const data = customMarkets.length ? { ...business, customMarkets } : business;
        const bytes = new TextEncoder().encode(JSON.stringify({ version: 1, revision, data }));
        try {
          await store.put(path, bytes, { contentType: "application/json", ...(current?.fileRevision === undefined ? { ifNoneMatch: true as const } : { ifRevision: current.fileRevision }) });
          return revision;
        } catch (error) {
          if (options.ifRevision !== undefined || attempt === 7 || (error as { code?: string }).code !== "storage_conflict") throw error;
        }
      }
      throw conflict();
    });
    writeTail = operation.then(() => undefined, () => undefined);
    return operation;
  }
  return {
    async read() {
      const record = await read();
      if (!record) return null;
      return { document: record.document, revision: record.revision };
    },
    async write(doc, options) {
      return update(next => { Object.keys(next).forEach(key => delete (next as unknown as Record<string, unknown>)[key]); Object.assign(next, structuredClone(doc)); }, options);
    },
  };
}
