// 签名请求记录仓储（需求「私钥管理签名记录」）：
// 开始即插入，结束更新同一行；按既定 500 条上限裁剪；不保存原始签名材料。
import type { PluginDatabaseConnection } from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";
import { VAULT_SIGNATURE_RECORD_LIMIT, VAULT_SIGNATURE_RECORDS_STORE } from "./database.js";

export type SignatureAuthorizationKind = "automatic" | "manual" | "unreported";
export type SignatureOutcome = "pending" | "completed" | "denied" | "cancelled" | "failed" | "unknown";

export interface SignatureRecordBegin {
  source: string;
  purpose: string;
  backend: "software";
  amountSatoshis?: string;
  authorizationKind: SignatureAuthorizationKind;
}

export interface SignatureRecord extends SignatureRecordBegin {
  requestId: string;
  requestedAtMs: number;
  finishedAtMs?: number;
  outcome: SignatureOutcome;
  errorCategory?: string;
}

export interface SignatureRecordListInput {
  filter?: "all" | "automatic" | "manual" | "abnormal";
  cursor?: string;
  limit?: number;
}

type StoredRecord = SignatureRecord;

function errorCategoryOf(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return error instanceof Error ? error.name || "Error" : "Error";
}

function isAbnormal(record: SignatureRecord): boolean {
  return record.outcome !== "completed" && record.outcome !== "pending";
}

/** 单请求游标迭代：回调返回 false 停止；范围/方向由调用方固定。 */
function iterateCursor(
  request: IDBRequest<IDBCursorWithValue | null>,
  visit: (cursor: IDBCursorWithValue) => boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) { resolve(); return; }
      let keepGoing: boolean;
      try {
        keepGoing = visit(cursor);
      } catch (error) {
        reject(error);
        return;
      }
      if (keepGoing) cursor.continue();
      else resolve();
    };
    request.onerror = () => reject(request.error);
  });
}

export function createSignatureRecordRepository(database: PluginDatabaseConnection) {
  async function trimToLimit(tx: IDBTransaction): Promise<void> {
    const store = tx.objectStore(VAULT_SIGNATURE_RECORDS_STORE);
    const index = store.index("byRequested");
    const total = await idbRequest(index.count());
    let excess = total - VAULT_SIGNATURE_RECORD_LIMIT;
    if (excess <= 0) return;
    await iterateCursor(index.openCursor(), (cursor) => {
      store.delete(cursor.primaryKey);
      excess -= 1;
      return excess > 0;
    });
  }

  return {
    async begin(input: SignatureRecordBegin): Promise<string> {
      const requestId = crypto.randomUUID();
      const record: StoredRecord = {
        ...input,
        requestId,
        requestedAtMs: Date.now(),
        outcome: "pending",
      };
      await database.run([VAULT_SIGNATURE_RECORDS_STORE], "readwrite", async (tx) => {
        tx.objectStore(VAULT_SIGNATURE_RECORDS_STORE).add(record);
        await trimToLimit(tx);
      });
      return requestId;
    },

    async finish(requestId: string, outcome: Exclude<SignatureOutcome, "pending">, error?: unknown): Promise<void> {
      await database.run([VAULT_SIGNATURE_RECORDS_STORE], "readwrite", async (tx) => {
        const store = tx.objectStore(VAULT_SIGNATURE_RECORDS_STORE);
        const current = await idbRequest(store.get(requestId) as IDBRequest<StoredRecord | undefined>);
        if (!current) return;
        store.put({
          ...current,
          outcome,
          finishedAtMs: Date.now(),
          ...(error === undefined ? {} : { errorCategory: errorCategoryOf(error) }),
        });
      });
    },

    async list(input: SignatureRecordListInput = {}): Promise<{ records: SignatureRecord[]; nextCursor?: string }> {
      const limit = Math.min(200, Math.max(1, input.limit ?? 50));
      const filter = input.filter ?? "all";
      return database.run([VAULT_SIGNATURE_RECORDS_STORE], "readonly", async (tx) => {
        const store = tx.objectStore(VAULT_SIGNATURE_RECORDS_STORE);
        let index: IDBIndex = store.index("byRequested");
        let range: IDBKeyRange | undefined;
        if (filter === "automatic" || filter === "manual") {
          index = store.index("byAuthorization");
          if (input.cursor) {
            const anchor = await idbRequest(store.get(input.cursor) as IDBRequest<StoredRecord | undefined>);
            if (!anchor) return { records: [] };
            range = IDBKeyRange.bound(
              [filter, Number.NEGATIVE_INFINITY, ""],
              [filter, anchor.requestedAtMs, anchor.requestId],
              false,
              true,
            );
          }
        } else if (input.cursor) {
          const anchor = await idbRequest(store.get(input.cursor) as IDBRequest<StoredRecord | undefined>);
          if (!anchor) return { records: [] };
          range = IDBKeyRange.upperBound([anchor.requestedAtMs, anchor.requestId], true);
        }
        const records: SignatureRecord[] = [];
        await iterateCursor(index.openCursor(range, "prev"), (cursor) => {
          const record = cursor.value as StoredRecord;
          if (filter !== "abnormal" || isAbnormal(record)) records.push(record);
          return records.length <= limit;
        });
        const page = records.slice(0, limit);
        return {
          records: page,
          ...(records.length > limit && page.length ? { nextCursor: page[page.length - 1]!.requestId } : {}),
        };
      });
    },
  };
}

export type SignatureRecordRepository = ReturnType<typeof createSignatureRecordRepository>;
