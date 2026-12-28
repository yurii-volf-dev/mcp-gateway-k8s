import crypto from "node:crypto";
import { Redis } from "ioredis";
import type {
  RateLimitDecision,
  RateLimiterStore,
  SessionRecord,
  SessionStore,
} from "./interfaces.js";

/**
 * Atomic Lua sliding-window rate limiter using a Redis sorted set.
 * Runs as a single Redis script so concurrent replicas observe the exact same ceiling N.
 */
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local max_req = tonumber(ARGV[3])
local member = ARGV[4]
local cutoff = now - window_ms

redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)

if count >= max_req then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldest_ts = now
  if oldest[2] ~= nil then
    oldest_ts = tonumber(oldest[2])
  end
  local retry_after = math.max(1, (oldest_ts + window_ms) - now)
  return {0, 0, retry_after}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window_ms + 5000)
local remaining = math.max(0, max_req - (count + 1))
return {1, remaining, 0}
`;

export function createRedisClient(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
  });
}

export class RedisRateLimiterStore implements RateLimiterStore {
  private readonly redis: Redis;
  private readonly keyPrefix: string;

  constructor(redis: Redis, keyPrefix = "mcp:rl:") {
    this.redis = redis;
    this.keyPrefix = keyPrefix;
  }

  async check(
    key: string,
    maxRequests: number,
    windowMs: number,
    nowMs: number = Date.now(),
  ): Promise<RateLimitDecision> {
    const member = `${nowMs}:${crypto.randomUUID()}`;
    const res = (await this.redis.eval(
      SLIDING_WINDOW_LUA,
      1,
      `${this.keyPrefix}${key}`,
      String(nowMs),
      String(windowMs),
      String(maxRequests),
      member,
    )) as [number, number, number];
    return {
      allowed: Number(res[0]) === 1,
      remaining: Number(res[1]),
      retryAfterMs: Number(res[2]),
    };
  }

  async resetKey(key: string): Promise<void> {
    await this.redis.del(`${this.keyPrefix}${key}`);
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.redis.ping()) === "PONG";
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

export class RedisSessionStore implements SessionStore {
  private readonly redis: Redis;
  private readonly keyPrefix: string;

  constructor(redis: Redis, keyPrefix = "mcp:sess:") {
    this.redis = redis;
    this.keyPrefix = keyPrefix;
  }

  async create(
    principalId: string,
    profile: "readonly" | "admin",
    ttlMs: number,
  ): Promise<SessionRecord> {
    const record: SessionRecord = {
      sessionId: crypto.randomUUID(),
      principalId,
      profile,
      createdAt: Date.now(),
    };
    await this.redis.set(`${this.keyPrefix}${record.sessionId}`, JSON.stringify(record), "PX", ttlMs);
    return record;
  }

  async get(sessionId: string): Promise<SessionRecord | null> {
    const raw = await this.redis.get(`${this.keyPrefix}${sessionId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as SessionRecord;
    } catch {
      return null;
    }
  }

  async touch(sessionId: string, ttlMs: number): Promise<void> {
    await this.redis.pexpire(`${this.keyPrefix}${sessionId}`, ttlMs);
  }

  async delete(sessionId: string): Promise<boolean> {
    return (await this.redis.del(`${this.keyPrefix}${sessionId}`)) > 0;
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.redis.ping()) === "PONG";
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    // Shared Redis client is closed by RedisRateLimiterStore or caller.
  }
}
