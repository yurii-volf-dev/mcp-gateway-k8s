import os from "node:os";

export type StoreBackend = "memory" | "distributed";

export interface GatewayConfig {
  host: string;
  port: number;
  podId: string;
  storeBackend: StoreBackend;
  redisUrl: string;
  databaseUrl: string;
  readonlyToken: string;
  adminToken: string;
  operatorSecret: string;
  allowedOrigins: readonly string[];
  maxBodyBytes: number;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  sessionTtlMs: number;
  approvalTtlMs: number;
  shutdownDrainMs: number;
}

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(): GatewayConfig {
  const storeRaw = (process.env["STORE_BACKEND"] ?? "memory").toLowerCase();
  const storeBackend: StoreBackend = storeRaw === "distributed" ? "distributed" : "memory";
  const allowedRaw = process.env["ALLOWED_ORIGINS"] ?? "";
  const allowedOrigins = allowedRaw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return {
    host: process.env["HOST"] ?? "0.0.0.0",
    port: parseIntEnv("PORT", 3333),
    podId: process.env["POD_ID"] ?? process.env["HOSTNAME"] ?? os.hostname(),
    storeBackend,
    redisUrl: process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379",
    databaseUrl:
      process.env["DATABASE_URL"] ?? "postgresql://mcp:mcp_gateway_dev@127.0.0.1:5432/mcp_gateway",
    readonlyToken: process.env["READONLY_TOKEN"] ?? "demo-readonly-token-change-me",
    adminToken: process.env["ADMIN_TOKEN"] ?? "demo-admin-token-change-me",
    operatorSecret: process.env["OPERATOR_SECRET"] ?? "demo-operator-secret-change-me",
    allowedOrigins,
    maxBodyBytes: parseIntEnv("MAX_BODY_BYTES", 65_536),
    rateLimitMax: parseIntEnv("RATE_LIMIT_MAX", 50),
    rateLimitWindowMs: parseIntEnv("RATE_LIMIT_WINDOW_MS", 60_000),
    sessionTtlMs: parseIntEnv("SESSION_TTL_MS", 1_800_000),
    approvalTtlMs: parseIntEnv("APPROVAL_TTL_MS", 300_000),
    shutdownDrainMs: parseIntEnv("SHUTDOWN_DRAIN_MS", 8_000),
  };
}
