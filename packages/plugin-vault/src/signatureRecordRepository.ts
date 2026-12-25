// 签名请求记录仓储（需求「私钥管理签名记录」）：
// 开始即插入，结束更新同一行；按既定 500 条上限裁剪；不保存原始签名材料。
import type { BsvNetwork, SqliteDomainClient, SqliteRow } from "@keymaster/contracts";

export type SignatureAuthorizationKind = "automatic" | "manual" | "unreported";
export type SignatureOutcome = "pending" | "completed" | "denied" | "cancelled" | "failed" | "unknown";

export interface SignatureRecordBegin {
  source: string;
  purpose: string;
  backend: "software";
  amountSatoshis?: string;
  authorizationKind: SignatureAuthorizationKind;
  /** 已验证 App 公钥归属（完整删除定位）；内部签名缺省。 */
  appPublicKeyHex?: string;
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

const DOMAIN = "vault";

function errorCategoryOf(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return error instanceof Error ? error.name || "Error" : "Error";
}

function toRecord(row: SqliteRow): SignatureRecord {
  const record: SignatureRecord = {
    requestId: String(row.request_id),
    requestedAtMs: Number(row.requested_at_ms),
    source: String(row.source),
    purpose: String(row.purpose),
    backend: String(row.backend) as SignatureRecord["backend"],
    authorizationKind: String(row.authorization_kind) as SignatureAuthorizationKind,
    outcome: String(row.outcome) as SignatureOutcome,
    ...(row.amount_satoshis === null || row.amount_satoshis === undefined
      ? {}
      : { amountSatoshis: String(row.amount_satoshis) }),
    ...(row.finished_at_ms === null || row.finished_at_ms === undefined
      ? {}
      : { finishedAtMs: Number(row.finished_at_ms) }),
    ...(row.error_category === null || row.error_category === undefined
      ? {}
      : { errorCategory: String(row.error_category) }),
    ...(row.app_public_key_hex === null || row.app_public_key_hex === undefined
      ? {}
      : { appPublicKeyHex: String(row.app_public_key_hex) }),
  };
  return record;
}

export function createSignatureRecordRepository(client: SqliteDomainClient, network: () => BsvNetwork) {
  return {
    async begin(input: SignatureRecordBegin): Promise<string> {
      const requestId = crypto.randomUUID();
      await client.transact(DOMAIN, [
        {
          statementId: "vault.insertRecord",
          params: [
            network(),
            requestId,
            Date.now(),
            input.source,
            input.purpose,
            input.backend,
            input.amountSatoshis ?? null,
            input.authorizationKind,
            input.appPublicKeyHex?.toLowerCase() ?? null,
          ],
        },
        { statementId: "vault.trimRecords", params: [network()] },
      ]);
      return requestId;
    },

    async deleteByApp(network: BsvNetwork, appPublicKeyHex: string): Promise<void> {
      await client.execute(DOMAIN, "vault.deleteRecordsByApp", [network, appPublicKeyHex.toLowerCase()]);
    },

    async finish(requestId: string, outcome: Exclude<SignatureOutcome, "pending">, error?: unknown): Promise<void> {
      await client.execute(DOMAIN, "vault.finishRecord", [
        outcome,
        Date.now(),
        error === undefined ? null : errorCategoryOf(error),
        network(),
        requestId,
      ]);
    },

    async list(input: SignatureRecordListInput = {}): Promise<{ records: SignatureRecord[]; nextCursor?: string }> {
      const limit = Math.min(200, Math.max(1, input.limit ?? 50));
      const filter = input.filter ?? "all";
      let anchor: SignatureRecord | undefined;
      if (input.cursor) {
        const rows = await client.query(DOMAIN, "vault.getRecord", [network(), input.cursor]);
        if (!rows[0]) return { records: [] };
        anchor = toRecord(rows[0]);
      }
      const fetchLimit = limit + 1;
      let rows: SqliteRow[];
      if (filter === "automatic" || filter === "manual") {
        rows = anchor
          ? await client.query(DOMAIN, "vault.listByAuthorizationAfter", [network(), filter, anchor.requestedAtMs, anchor.requestId, fetchLimit])
          : await client.query(DOMAIN, "vault.listByAuthorization", [network(), filter, fetchLimit]);
      } else if (filter === "abnormal") {
        rows = anchor
          ? await client.query(DOMAIN, "vault.listAbnormalAfter", [network(), anchor.requestedAtMs, anchor.requestId, fetchLimit])
          : await client.query(DOMAIN, "vault.listAbnormal", [network(), fetchLimit]);
      } else {
        rows = anchor
          ? await client.query(DOMAIN, "vault.listAllAfter", [network(), anchor.requestedAtMs, anchor.requestId, fetchLimit])
          : await client.query(DOMAIN, "vault.listAll", [network(), fetchLimit]);
      }
      const page = rows.slice(0, limit).map(toRecord);
      return {
        records: page,
        ...(rows.length > limit && page.length ? { nextCursor: page[page.length - 1]!.requestId } : {}),
      };
    },
  };
}

export type SignatureRecordRepository = ReturnType<typeof createSignatureRecordRepository>;
