// BitFS 独立售价与系统统一价：真值存共享 SQLite 的 bitfs 域
// （bitfs_seller_prices / bitfs_seller_system，按 Seed Hash 分行，显式零价有效）。
// MSFile 只经 public_bitfs_file_prices_v1 视图读取价格集合（搜索筛选），
// 价格写入与最终解释权归 BitFS；MsFileService 的内存缓存经本端口预热与写穿。
import type {
  MsFileSellerFilePrice,
  MsFileSellerFilePrices,
  MsFileSellerSystemPricing,
  SqliteDomainClient,
  SqliteRow,
  SqliteStep,
} from "@keymaster/contracts";
import { isValidMsFileHashHex, normalizeMsFileSatoshiAmount } from "@keymaster/contracts";

const DOMAIN = "bitfs";

export interface BitfsSellerPricingPort {
  getSellerSystemPricing(): Promise<MsFileSellerSystemPricing>;
  putSellerSystemPricing(pricing: MsFileSellerSystemPricing): Promise<void>;
  getSellerFilePrice(seedHashHex: string): Promise<MsFileSellerFilePrice | undefined>;
  setSellerFilePrice(seedHashHex: string, price: MsFileSellerFilePrice): Promise<void>;
  resetSellerFilePrice(seedHashHex: string): Promise<void>;
  listSellerPricedEntries(): Promise<Array<{ seedHashHex: string; price: MsFileSellerFilePrice }>>;
  listSellerPricedHashes(): Promise<string[]>;
  getSellerSystemPrices(): Promise<MsFileSellerFilePrice | null>;
  setSellerSystemPrices(price: MsFileSellerFilePrice): Promise<void>;
  resetSellerSystemPrices(): Promise<void>;
}

function fail(message: string): never {
  throw new Error(message);
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function normalizePricePair(price: MsFileSellerFilePrice | undefined): MsFileSellerFilePrice {
  if (!price) fail("Invalid seller system price");
  const seedPriceSatoshis = normalizeMsFileSatoshiAmount(price.seedPriceSatoshis);
  const fullBlockPriceSatoshis = normalizeMsFileSatoshiAmount(price.fullBlockPriceSatoshis);
  if (seedPriceSatoshis === undefined || fullBlockPriceSatoshis === undefined) fail("Invalid seller system price");
  return { seedPriceSatoshis, fullBlockPriceSatoshis };
}

interface SellerPriceRow {
  seedHashHex: string;
  seedPriceSatoshis: string;
  fullBlockPriceSatoshis: string;
  updatedAt: string;
}

export function createBitfsSellerPricing(connection: SqliteDomainClient, network: () => "main" | "test"): BitfsSellerPricingPort {
  // 报价按网络分行：同一 Seed 在两网可设不同价格，互不覆盖。
  if (!connection) throw new Error("BitFS seller pricing requires a database connection");
  const pricePairOf = (row: SellerPriceRow): MsFileSellerFilePrice =>
    ({ seedPriceSatoshis: row.seedPriceSatoshis, fullBlockPriceSatoshis: row.fullBlockPriceSatoshis });
  const priceRowFromSql = (row: SqliteRow): SellerPriceRow => ({
    seedHashHex: bytesToHex(row.seed_hash as Uint8Array),
    seedPriceSatoshis: String(row.seed_price_satoshis),
    fullBlockPriceSatoshis: String(row.full_block_price_satoshis),
    updatedAt: String(row.updated_at),
  });
  const readSellerPriceRow = async (seedHashHex: string): Promise<SellerPriceRow | undefined> => {
    const rows = await connection.query(DOMAIN, "bitfs.getSellerPrice", [network(), hexToBytes(seedHashHex)]);
    return rows[0] ? priceRowFromSql(rows[0]) : undefined;
  };
  const readSystemRow = async (): Promise<MsFileSellerFilePrice | undefined> => {
    const rows = await connection.query(DOMAIN, "bitfs.getSellerSystemPrice", [network()]);
    if (!rows[0]) return undefined;
    return {
      seedPriceSatoshis: String(rows[0].seed_price_satoshis),
      fullBlockPriceSatoshis: String(rows[0].full_block_price_satoshis),
    };
  };

  return {
    async getSellerSystemPricing() {
      const [system, priceRows] = await Promise.all([
        readSystemRow(),
        connection.query(DOMAIN, "bitfs.listSellerPrices", [network()]),
      ]);
      const files: MsFileSellerFilePrices = {};
      for (const row of priceRows.map(priceRowFromSql)) files[row.seedHashHex] = pricePairOf(row);
      return { ...(system ? { prices: system } : {}), files };
    },
    async putSellerSystemPricing(pricing) {
      const now = new Date().toISOString();
      const system = pricing?.prices ? normalizePricePair(pricing.prices) : undefined;
      const files = new Map<string, MsFileSellerFilePrice>();
      for (const [seedHashHex, price] of Object.entries(pricing?.files ?? {})) {
        if (!isValidMsFileHashHex(seedHashHex)) throw new Error("Invalid seller file price seed hash");
        files.set(seedHashHex, normalizePricePair(price));
      }
      const existingRows = await connection.query(DOMAIN, "bitfs.listSellerPrices", [network()]);
      const steps: SqliteStep[] = [];
      if (system) {
        steps.push({ statementId: "bitfs.upsertSellerSystemPrice", params: [network(), system.seedPriceSatoshis, system.fullBlockPriceSatoshis, now] });
      } else {
        steps.push({ statementId: "bitfs.deleteSellerSystemPrice", params: [network()] });
      }
      for (const row of existingRows.map(priceRowFromSql)) {
        if (!files.has(row.seedHashHex)) {
          steps.push({ statementId: "bitfs.deleteSellerPrice", params: [network(), hexToBytes(row.seedHashHex)] });
        }
      }
      for (const [seedHashHex, price] of files) {
        steps.push({
          statementId: "bitfs.upsertSellerPrice",
          params: [network(), hexToBytes(seedHashHex), price.seedPriceSatoshis, price.fullBlockPriceSatoshis, now],
        });
      }
      await connection.transact(DOMAIN, steps);
    },
    async getSellerFilePrice(seedHashHex) {
      const seed = seedHashHex.toLowerCase();
      if (!isValidMsFileHashHex(seed)) return undefined;
      const row = await readSellerPriceRow(seed);
      return row ? pricePairOf(row) : undefined;
    },
    async setSellerFilePrice(seedHashHex, price) {
      const seed = seedHashHex.toLowerCase();
      if (!isValidMsFileHashHex(seed)) throw new Error("Invalid seller file price seed hash");
      const normalized = normalizePricePair(price);
      const now = new Date().toISOString();
      await connection.execute(DOMAIN, "bitfs.upsertSellerPrice", [network(), hexToBytes(seed), normalized.seedPriceSatoshis, normalized.fullBlockPriceSatoshis, now]);
    },
    async resetSellerFilePrice(seedHashHex) {
      const seed = seedHashHex.toLowerCase();
      if (!isValidMsFileHashHex(seed)) return;
      await connection.execute(DOMAIN, "bitfs.deleteSellerPrice", [network(), hexToBytes(seed)]);
    },
    async listSellerPricedEntries() {
      const rows = await connection.query(DOMAIN, "bitfs.listSellerPrices", [network()]);
      return rows.map(priceRowFromSql).map((row) => ({ seedHashHex: row.seedHashHex, price: pricePairOf(row) }));
    },
    async listSellerPricedHashes() {
      const rows = await connection.query(DOMAIN, "bitfs.listSellerPrices", [network()]);
      return rows.map((row) => bytesToHex(row.seed_hash as Uint8Array));
    },
    async getSellerSystemPrices() {
      return (await readSystemRow()) ?? null;
    },
    async setSellerSystemPrices(price) {
      const normalized = normalizePricePair(price);
      const now = new Date().toISOString();
      await connection.execute(DOMAIN, "bitfs.upsertSellerSystemPrice", [network(), normalized.seedPriceSatoshis, normalized.fullBlockPriceSatoshis, now]);
    },
    async resetSellerSystemPrices() {
      await connection.execute(DOMAIN, "bitfs.deleteSellerSystemPrice", [network()]);
    },
  };
}
