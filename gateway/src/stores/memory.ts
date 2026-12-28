import crypto from "node:crypto";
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
  ApprovalStore,
  AuditChainVerification,
  AuditEntryInput,
  AuditSink,
  RateLimitDecision,
  RateLimiterStore,
  SessionRecord,
  SessionStore,
} from "./interfaces.js";

const GENESIS_HASH = "0".repeat(64);

function hashAuditEntry(
  seq: number,
  prevHash: string,
  timestamp: number,
  entry: AuditEntryInput,
): string {
  const canonical = JSON.stringify({
    seq,
    prevHash,
    timestamp,
    event: entry.event,
    principalId: entry.principalId,
    podId: entry.podId,
    outcome: entry.outcome,
    details: sortJsonValue(entry.details),
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export class MemoryRateLimiterStore implements RateLimiterStore {
  private readonly buckets = new Map<string, number[]>();

  async check(
    key: string,
    maxRequests: number,
    windowMs: number,
    nowMs: number = Date.now(),
  ): Promise<RateLimitDecision> {
    const cutoff = nowMs - windowMs;
    const active = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (active.length >= maxRequests) {
      const oldest = active[0] ?? nowMs;
      this.buckets.set(key, active);
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(1, oldest + windowMs - nowMs),
      };
    }
    active.push(nowMs);
    this.buckets.set(key, active);
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - active.length),
      retryAfterMs: 0,
    };
  }

  async resetKey(key: string): Promise<void> {
    this.buckets.delete(key);
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, { record: SessionRecord; expiresAt: number }>();

  async create(principalId: string, profile: "readonly" | "admin", ttlMs: number): Promise<SessionRecord> {
    const now = Date.now();
    const record: SessionRecord = {
      sessionId: crypto.randomUUID(),
      principalId,
      profile,
      createdAt: now,
    };
    this.sessions.set(record.sessionId, { record, expiresAt: now + ttlMs });
    return { ...record };
  }

  async get(sessionId: string): Promise<SessionRecord | null> {
    const hit = this.sessions.get(sessionId);
    if (!hit) return null;
    if (Date.now() > hit.expiresAt) {
      this.sessions.delete(sessionId);
      return null;
    }
    return { ...hit.record };
  }

  async touch(sessionId: string, ttlMs: number): Promise<void> {
    const hit = this.sessions.get(sessionId);
    if (hit) {
      hit.expiresAt = Date.now() + ttlMs;
    }
  }

  async delete(sessionId: string): Promise<boolean> {
    return this.sessions.delete(sessionId);
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

export class MemoryApprovalStore implements ApprovalStore {
  private readonly records = new Map<string, ApprovalRecord>();

  async requestApproval(
    principalId: string,
    toolName: string,
    args: Record<string, unknown>,
    ttlMs: number,
    nowMs: number = Date.now(),
  ): Promise<ApprovalRecord> {
    const record: ApprovalRecord = {
      approvalId: crypto.randomUUID(),
      challengeCode: generateChallengeCode(),
      toolName,
      payloadHash: canonicalPayloadHash(toolName, args),
      requestedBy: principalId,
      createdAt: nowMs,
      expiresAt: nowMs + ttlMs,
      status: "pending",
    };
    this.records.set(record.approvalId, record);
    return { ...record };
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
    const record = this.records.get(approvalId);
    if (!record) {
      return { ok: false, code: "NOT_FOUND", message: `Approval "${approvalId}" not found` };
    }
    if (nowMs > record.expiresAt) {
      return { ok: false, code: "EXPIRED", message: `Approval "${approvalId}" has expired` };
    }
    if (record.status !== "pending") {
      return {
        ok: false,
        code: "INVALID_STATE",
        message: `Approval "${approvalId}" is in status "${record.status}"`,
      };
    }
    if (!constantTimeEqual(challengeCode.trim().toUpperCase(), record.challengeCode)) {
      return { ok: false, code: "INVALID_CHALLENGE", message: "Challenge code mismatch" };
    }
    record.status = "approved";
    record.approvedBy = approvedBy;
    record.approvedAt = nowMs;
    return { ok: true, record: { ...record } };
  }

  async consumeApproval(
    approvalId: string,
    toolName: string,
    args: Record<string, unknown>,
    podId: string,
    nowMs: number = Date.now(),
  ): Promise<ApprovalConsumeResult> {
    const record = this.records.get(approvalId);
    if (!record) {
      return { ok: false, code: "NOT_FOUND", message: `Approval "${approvalId}" not found` };
    }
    if (record.status === "consumed") {
      return {
        ok: false,
        code: "ALREADY_CONSUMED",
        message: `Approval "${approvalId}" has already been consumed`,
      };
    }
    if (record.status !== "approved") {
      return {
        ok: false,
        code: "NOT_APPROVED",
        message: `Approval "${approvalId}" has status "${record.status}"`,
      };
    }
    if (nowMs > record.expiresAt) {
      return { ok: false, code: "EXPIRED", message: `Approval "${approvalId}" has expired` };
    }
    if (record.toolName !== toolName) {
      return {
        ok: false,
        code: "TOOL_MISMATCH",
        message: `Approval bound to "${record.toolName}", not "${toolName}"`,
      };
    }
    const actualHash = canonicalPayloadHash(toolName, args);
    if (!constantTimeEqual(actualHash, record.payloadHash)) {
      return {
        ok: false,
        code: "PAYLOAD_HASH_MISMATCH",
        message: "Tool arguments do not match approved SHA-256 payload digest",
      };
    }
    record.status = "consumed";
    record.consumedAt = nowMs;
    record.consumedByPod = podId;
    return { ok: true, record: { ...record } };
  }

  async countPending(nowMs: number = Date.now()): Promise<number> {
    let count = 0;
    for (const r of this.records.values()) {
      if (r.status === "pending" && nowMs <= r.expiresAt) count++;
    }
    return count;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

interface StoredAuditRow {
  seq: number;
  prevHash: string;
  entryHash: string;
  timestamp: number;
  entry: AuditEntryInput;
}

export class MemoryAuditSink implements AuditSink {
  private readonly rows: StoredAuditRow[] = [];

  async append(entry: AuditEntryInput): Promise<void> {
    const seq = this.rows.length + 1;
    const prevHash = this.rows[this.rows.length - 1]?.entryHash ?? GENESIS_HASH;
    const timestamp = Date.now();
    const entryHash = hashAuditEntry(seq, prevHash, timestamp, entry);
    this.rows.push({ seq, prevHash, entryHash, timestamp, entry });
  }

  async verifyChain(): Promise<AuditChainVerification> {
    let expectedPrev = GENESIS_HASH;
    for (const row of this.rows) {
      if (row.prevHash !== expectedPrev) {
        return { ok: false, entries: this.rows.length, tipHash: expectedPrev, brokenAtSeq: row.seq };
      }
      const recomputed = hashAuditEntry(row.seq, row.prevHash, row.timestamp, row.entry);
      if (recomputed !== row.entryHash) {
        return { ok: false, entries: this.rows.length, tipHash: expectedPrev, brokenAtSeq: row.seq };
      }
      expectedPrev = row.entryHash;
    }
    return { ok: true, entries: this.rows.length, tipHash: expectedPrev };
  }

  async count(): Promise<number> {
    return this.rows.length;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}
