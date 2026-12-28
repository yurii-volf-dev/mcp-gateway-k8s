import crypto from "node:crypto";

export type RoleProfile = "readonly" | "admin";

export interface Principal {
  id: string;
  profile: RoleProfile;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export class PolicyEngine {
  private readonly readonlyToken: string;
  private readonly adminToken: string;

  constructor(readonlyToken: string, adminToken: string) {
    this.readonlyToken = readonlyToken;
    this.adminToken = adminToken;
  }

  authenticateBearer(authHeader: string | undefined): Principal | null {
    if (!authHeader) return null;
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match || !match[1]) return null;
    const token = match[1].trim();
    if (constantTimeEqual(token, this.adminToken)) {
      return { id: "principal-admin", profile: "admin" };
    }
    if (constantTimeEqual(token, this.readonlyToken)) {
      return { id: "principal-readonly", profile: "readonly" };
    }
    return null;
  }

  canAccessTool(principal: Principal, requiredProfile: RoleProfile): boolean {
    if (requiredProfile === "readonly") return true;
    return principal.profile === "admin";
  }
}

export function sortJsonValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(sortJsonValue);
  }
  if (typeof val === "object" && val !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      const child = (val as Record<string, unknown>)[key];
      if (child !== undefined) {
        out[key] = sortJsonValue(child);
      }
    }
    return out;
  }
  return val;
}

export function canonicalPayloadHash(toolName: string, args: Record<string, unknown>): string {
  const sanitizedArgs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k !== "approvalId" && v !== undefined) {
      sanitizedArgs[k] = v;
    }
  }
  const canonical = JSON.stringify({
    toolName,
    args: sortJsonValue(sanitizedArgs),
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function generateChallengeCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) {
    const b = bytes[i] ?? 0;
    out += alphabet[b % alphabet.length];
  }
  return out;
}
