export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export interface RateLimiterStore {
  check(key: string, maxRequests: number, windowMs: number, nowMs?: number): Promise<RateLimitDecision>;
  resetKey(key: string): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export interface SessionRecord {
  sessionId: string;
  principalId: string;
  profile: "readonly" | "admin";
  createdAt: number;
}

export interface SessionStore {
  create(principalId: string, profile: "readonly" | "admin", ttlMs: number): Promise<SessionRecord>;
  get(sessionId: string): Promise<SessionRecord | null>;
  touch(sessionId: string, ttlMs: number): Promise<void>;
  delete(sessionId: string): Promise<boolean>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export type ApprovalStatus = "pending" | "approved" | "consumed";

export interface ApprovalRecord {
  approvalId: string;
  challengeCode: string;
  toolName: string;
  payloadHash: string;
  requestedBy: string;
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  approvedBy?: string;
  approvedAt?: number;
  consumedAt?: number;
  consumedByPod?: string;
}

export type ApprovalApproveError =
  | "NOT_FOUND"
  | "EXPIRED"
  | "INVALID_SECRET"
  | "INVALID_CHALLENGE"
  | "INVALID_STATE";

export type ApprovalApproveResult =
  | { ok: true; record: ApprovalRecord }
  | { ok: false; code: ApprovalApproveError; message: string };

export type ApprovalConsumeError =
  | "NOT_FOUND"
  | "NOT_APPROVED"
  | "ALREADY_CONSUMED"
  | "EXPIRED"
  | "TOOL_MISMATCH"
  | "PAYLOAD_HASH_MISMATCH";

export type ApprovalConsumeResult =
  | { ok: true; record: ApprovalRecord }
  | { ok: false; code: ApprovalConsumeError; message: string };

export interface ApprovalStore {
  requestApproval(
    principalId: string,
    toolName: string,
    args: Record<string, unknown>,
    ttlMs: number,
    nowMs?: number,
  ): Promise<ApprovalRecord>;
  approve(
    approvalId: string,
    challengeCode: string,
    operatorSecret: string,
    expectedOperatorSecret: string,
    approvedBy: string,
    nowMs?: number,
  ): Promise<ApprovalApproveResult>;
  consumeApproval(
    approvalId: string,
    toolName: string,
    args: Record<string, unknown>,
    podId: string,
    nowMs?: number,
  ): Promise<ApprovalConsumeResult>;
  countPending(nowMs?: number): Promise<number>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export interface AuditEntryInput {
  event: string;
  principalId: string;
  podId: string;
  outcome: "allowed" | "denied" | "rate_limited" | "error";
  details: Record<string, unknown>;
}

export interface AuditChainVerification {
  ok: boolean;
  entries: number;
  tipHash: string;
  brokenAtSeq?: number;
}

export interface AuditSink {
  append(entry: AuditEntryInput): Promise<void>;
  verifyChain(): Promise<AuditChainVerification>;
  count(): Promise<number>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}
