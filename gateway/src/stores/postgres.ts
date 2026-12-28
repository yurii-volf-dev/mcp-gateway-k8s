import crypto from "node:crypto";
import pg from "pg";
import {
  canonicalPayloadHash,
  constantTimeEqual,
  generateChallengeCode,
  sortJsonValue,
} from "../policy.js";
import type {
  ApprovalApproveResult,
  ApprovalConsumeResult,
  ApprovalRecord,
  ApprovalStatus,
  ApprovalStore,
  AuditChainVerification,
  AuditEntryInput,
  AuditSink,
} from "./interfaces.js";

const { Pool } = pg;
const GENESIS_HASH = "0".repeat(64);
const AUDIT_ADVISORY_LOCK_KEY = 772401;

export const POSTGRES_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS mcp_approvals (
  approval_id TEXT PRIMARY KEY,
  challenge_code TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  status TEXT NOT NULL,
  approved_by TEXT,
  approved_at BIGINT,
  consumed_at BIGINT,
  consumed_by_pod TEXT
);
CREATE INDEX IF NOT EXISTS idx_mcp_approvals_status ON mcp_approvals(status, expires_at);

CREATE TABLE IF NOT EXISTS mcp_audit_log (
  seq BIGSERIAL PRIMARY KEY,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  timestamp BIGINT NOT NULL,
  event TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  pod_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  details_json TEXT NOT NULL
);
`;

function hashAuditRow(
  seq: number,
  prevHash: string,
  timestamp: number,
  event: string,
  principalId: string,
  podId: string,
  outcome: string,
  details: Record<string, unknown>,
): string {
  const canonical = JSON.stringify({
    seq,
    prevHash,
    timestamp,
    event,
    principalId,
    podId,
    outcome,
    details: sortJsonValue(details),
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function mapApprovalRow(row: Record<string, unknown>): ApprovalRecord {
  const rec: ApprovalRecord = {
    approvalId: String(row["approval_id"]),
    challengeCode: String(row["challenge_code"]),
    toolName: String(row["tool_name"]),
    payloadHash: String(row["payload_hash"]),
    requestedBy: String(row["requested_by"]),
    createdAt: Number(row["created_at"]),
    expiresAt: Number(row["expires_at"]),
    status: String(row["status"]) as ApprovalStatus,
  };
  if (row["approved_by"] != null) rec.approvedBy = String(row["approved_by"]);
  if (row["approved_at"] != null) rec.approvedAt = Number(row["approved_at"]);
  if (row["consumed_at"] != null) rec.consumedAt = Number(row["consumed_at"]);
  if (row["consumed_by_pod"] != null) rec.consumedByPod = String(row["consumed_by_pod"]);
  return rec;
}

export function createPgPool(databaseUrl: string): pg.Pool {
  return new Pool({
    connectionString: databaseUrl,
    max: 12,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export async function runMigrations(pool: pg.Pool): Promise<void> {
  await pool.query(POSTGRES_MIGRATION_SQL);
}

export class PostgresApprovalStore implements ApprovalStore {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async requestApproval(
    principalId: string,
    toolName: string,
    args: Record<string, unknown>,
    ttlMs: number,
    nowMs: number = Date.now(),
  ): Promise<ApprovalRecord> {
    const approvalId = crypto.randomUUID();
    const challengeCode = generateChallengeCode();
    const payloadHash = canonicalPayloadHash(toolName, args);
    const expiresAt = nowMs + ttlMs;
    const res = await this.pool.query(
      `INSERT INTO mcp_approvals (
         approval_id, challenge_code, tool_name, payload_hash,
         requested_by, created_at, expires_at, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
       RETURNING *`,
      [approvalId, challengeCode, toolName, payloadHash, principalId, nowMs, expiresAt],
    );
    return mapApprovalRow(res.rows[0] as Record<string, unknown>);
  }

  async approve(
    approvalId: string,
    challengeCode: string,
    operatorSecret: string,
    expectedOperatorSecret: string,
    approvedBy: string,
    nowMs: number = Date.now(),
  ): Promise<ApprovalApproveResult> {
    if (!constantTimeEqual(operatorSecret, expectedOperatorSecret)) {
      return { ok: false, code: "INVALID_SECRET", message: "Operator secret is invalid" };
    }
    const curRes = await this.pool.query("SELECT * FROM mcp_approvals WHERE approval_id = $1", [
      approvalId,
    ]);
    if (curRes.rows.length === 0) {
      return { ok: false, code: "NOT_FOUND", message: `Approval "${approvalId}" not found` };
    }
    const existing = mapApprovalRow(curRes.rows[0] as Record<string, unknown>);
    if (nowMs > existing.expiresAt) {
      return { ok: false, code: "EXPIRED", message: `Approval "${approvalId}" has expired` };
    }
    if (existing.status !== "pending") {
      return {
        ok: false,
        code: "INVALID_STATE",
        message: `Approval "${approvalId}" is in status "${existing.status}"`,
      };
    }
    if (!constantTimeEqual(challengeCode.trim().toUpperCase(), existing.challengeCode)) {
      return { ok: false, code: "INVALID_CHALLENGE", message: "Challenge code mismatch" };
    }
    const upd = await this.pool.query(
      `UPDATE mcp_approvals
       SET status = 'approved', approved_by = $1, approved_at = $2
       WHERE approval_id = $3 AND status = 'pending' AND expires_at >= $2
       RETURNING *`,
      [approvedBy, nowMs, approvalId],
    );
    if (upd.rows.length === 0) {
      return {
        ok: false,
        code: "INVALID_STATE",
        message: `Approval "${approvalId}" changed concurrently`,
      };
    }
    return { ok: true, record: mapApprovalRow(upd.rows[0] as Record<string, unknown>) };
  }

  async consumeApproval(
    approvalId: string,
    toolName: string,
    args: Record<string, unknown>,
    podId: string,
    nowMs: number = Date.now(),
  ): Promise<ApprovalConsumeResult> {
    const actualHash = canonicalPayloadHash(toolName, args);
    // Atomic single-use transition across all replicas: strictly one row update wins.
    const upd = await this.pool.query(
      `UPDATE mcp_approvals
       SET status = 'consumed', consumed_at = $1, consumed_by_pod = $2
       WHERE approval_id = $3
         AND status = 'approved'
         AND expires_at >= $1
         AND tool_name = $4
         AND payload_hash = $5
       RETURNING *`,
      [nowMs, podId, approvalId, toolName, actualHash],
    );
    if (upd.rows.length === 1) {
      return { ok: true, record: mapApprovalRow(upd.rows[0] as Record<string, unknown>) };
    }

    // Inspect row only on miss to return precise diagnostic error code.
    const curRes = await this.pool.query("SELECT * FROM mcp_approvals WHERE approval_id = $1", [
      approvalId,
    ]);
    if (curRes.rows.length === 0) {
      return { ok: false, code: "NOT_FOUND", message: `Approval "${approvalId}" not found` };
    }
    const existing = mapApprovalRow(curRes.rows[0] as Record<string, unknown>);
    if (existing.status === "consumed") {
      return {
        ok: false,
        code: "ALREADY_CONSUMED",
        message: `Approval "${approvalId}" has already been consumed`,
      };
    }
    if (existing.status !== "approved") {
      return {
        ok: false,
        code: "NOT_APPROVED",
        message: `Approval "${approvalId}" has status "${existing.status}"`,
      };
    }
    if (nowMs > existing.expiresAt) {
      return { ok: false, code: "EXPIRED", message: `Approval "${approvalId}" has expired` };
    }
    if (existing.toolName !== toolName) {
      return {
        ok: false,
        code: "TOOL_MISMATCH",
        message: `Approval bound to "${existing.toolName}", not "${toolName}"`,
      };
    }
    return {
      ok: false,
      code: "PAYLOAD_HASH_MISMATCH",
      message: "Tool arguments do not match approved SHA-256 payload digest",
    };
  }

  async countPending(nowMs: number = Date.now()): Promise<number> {
    const res = await this.pool.query(
      "SELECT COUNT(*)::int AS c FROM mcp_approvals WHERE status = 'pending' AND expires_at >= $1",
      [nowMs],
    );
    return Number((res.rows[0] as { c: number }).c);
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export class PostgresAuditSink implements AuditSink {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async append(entry: AuditEntryInput): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Transaction-scoped advisory lock serializes chain appends across all pods.
      await client.query("SELECT pg_advisory_xact_lock($1)", [AUDIT_ADVISORY_LOCK_KEY]);
      const tipRes = await client.query(
        "SELECT seq, entry_hash FROM mcp_audit_log ORDER BY seq DESC LIMIT 1",
      );
      const lastSeq = tipRes.rows.length > 0 ? Number((tipRes.rows[0] as { seq: string }).seq) : 0;
      const prevHash =
        tipRes.rows.length > 0
          ? String((tipRes.rows[0] as { entry_hash: string }).entry_hash)
          : GENESIS_HASH;
      const nextSeq = lastSeq + 1;
      const timestamp = Date.now();
      const entryHash = hashAuditRow(
        nextSeq,
        prevHash,
        timestamp,
        entry.event,
        entry.principalId,
        entry.podId,
        entry.outcome,
        entry.details,
      );
      await client.query(
        `INSERT INTO mcp_audit_log (
           seq, prev_hash, entry_hash, timestamp, event, principal_id, pod_id, outcome, details_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          nextSeq,
          prevHash,
          entryHash,
          timestamp,
          entry.event,
          entry.principalId,
          entry.podId,
          entry.outcome,
          JSON.stringify(entry.details),
        ],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async verifyChain(): Promise<AuditChainVerification> {
    const res = await this.pool.query(
      "SELECT seq, prev_hash, entry_hash, timestamp, event, principal_id, pod_id, outcome, details_json FROM mcp_audit_log ORDER BY seq ASC",
    );
    let expectedPrev = GENESIS_HASH;
    for (const raw of res.rows) {
      const row = raw as Record<string, unknown>;
      const seq = Number(row["seq"]);
      const prevHash = String(row["prev_hash"]);
      const entryHash = String(row["entry_hash"]);
      if (prevHash !== expectedPrev) {
        return { ok: false, entries: res.rows.length, tipHash: expectedPrev, brokenAtSeq: seq };
      }
      const recomputed = hashAuditRow(
        seq,
        prevHash,
        Number(row["timestamp"]),
        String(row["event"]),
        String(row["principal_id"]),
        String(row["pod_id"]),
        String(row["outcome"]),
        JSON.parse(String(row["details_json"])) as Record<string, unknown>,
      );
      if (recomputed !== entryHash) {
        return { ok: false, entries: res.rows.length, tipHash: expectedPrev, brokenAtSeq: seq };
      }
      expectedPrev = entryHash;
    }
    return { ok: true, entries: res.rows.length, tipHash: expectedPrev };
  }

  async count(): Promise<number> {
    const res = await this.pool.query("SELECT COUNT(*)::int AS c FROM mcp_audit_log");
    return Number((res.rows[0] as { c: number }).c);
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    // Shared PG pool is closed by PostgresApprovalStore or caller.
  }
}
