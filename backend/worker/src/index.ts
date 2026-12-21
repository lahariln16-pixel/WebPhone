import { DurableObject } from "cloudflare:workers";

interface Env {
  PAIRINGS: DurableObjectNamespace<PairingSession>;
  ALLOWED_ORIGINS?: string;
}

type PairState = "waiting" | "claimed" | "approved" | "revoked";

interface PairRecord {
  [key: string]: string | number | null;
  code_hash: string;
  browser_hash: string;
  claim_hash: string | null;
  device_name: string | null;
  device_token: string | null;
  state: PairState;
  expires_at: number;
  attempts: number;
}

const json = (data: unknown, status = 200, headers: HeadersInit = {}) => {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
};

const randomHex = (bytes = 32) => {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function safeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i += 1) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

function allowedOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  return allowed.includes(origin);
}

function corsHeaders(request: Request, env: Env): HeadersInit {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  return {
    "access-control-allow-origin": origin && allowed.includes(origin) ? origin : "null",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "Content-Type",
    "access-control-max-age": "600",
    "vary": "Origin",
  };
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get("Content-Length") ?? 0);
  if (length > 4096) return null;
  try {
    const value: unknown = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function requiredString(body: Record<string, unknown>, key: string, max = 256): string | null {
  const value = body[key];
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

export class PairingSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS pairing (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          code_hash TEXT NOT NULL,
          browser_hash TEXT NOT NULL,
          claim_hash TEXT,
          device_name TEXT,
          device_token TEXT,
          state TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0
        )
      `);
    });
  }

  start(codeHash: string, browserHash: string, expiresAt: number): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO pairing (id, code_hash, browser_hash, state, expires_at, attempts) VALUES (1, ?, ?, 'waiting', ?, 0)",
      codeHash, browserHash, expiresAt,
    );
  }

  async claim(codeHash: string, deviceName: string): Promise<{ claimSecret: string } | { error: string }> {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id = 1").toArray()[0];
    if (!row || Date.now() > row.expires_at) return { error: "pairing_expired" };
    if (row.state !== "waiting") return { error: "pairing_unavailable" };
    if (row.attempts >= 5) return { error: "too_many_attempts" };

    this.ctx.storage.sql.exec("UPDATE pairing SET attempts = attempts + 1 WHERE id = 1");
    if (!safeEqual(row.code_hash, codeHash)) return { error: "invalid_code" };

    const claimSecret = randomHex();
    this.ctx.storage.sql.exec(
      "UPDATE pairing SET claim_hash = ?, device_name = ?, state = 'claimed' WHERE id = 1",
      // The caller hashes this secret before storing it.
      await sha256(claimSecret), deviceName,
    );
    return { claimSecret };
  }

  status(browserHash: string): { state: PairState; deviceName: string | null; expiresAt: number } | { error: string } {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id = 1").toArray()[0];
    if (!row || !safeEqual(row.browser_hash, browserHash)) return { error: "unauthorized" };
    if (row.state !== "approved" && Date.now() > row.expires_at) return { error: "pairing_expired" };
    return { state: row.state, deviceName: row.device_name, expiresAt: row.expires_at };
  }

  approve(browserHash: string): { ok: true } | { error: string } {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id = 1").toArray()[0];
    if (!row || !safeEqual(row.browser_hash, browserHash)) return { error: "unauthorized" };
    if (Date.now() > row.expires_at) return { error: "pairing_expired" };
    if (row.state !== "claimed") return { error: "device_not_claimed" };
    this.ctx.storage.sql.exec(
      "UPDATE pairing SET state = 'approved', device_token = ? WHERE id = 1",
      randomHex(),
    );
    return { ok: true };
  }

  revoke(browserHash: string): { ok: true } | { error: string } {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id = 1").toArray()[0];
    if (!row || !safeEqual(row.browser_hash, browserHash)) return { error: "unauthorized" };
    this.ctx.storage.sql.exec("UPDATE pairing SET state = 'revoked', device_token = NULL, claim_hash = NULL WHERE id = 1");
    return { ok: true };
  }

  async complete(claimSecret: string): Promise<{ deviceToken: string } | { error: string }> {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id = 1").toArray()[0];
    if (!row || !row.claim_hash || !safeEqual(row.claim_hash, await sha256(claimSecret))) return { error: "unauthorized" };
    if (row.state === "revoked") return { error: "device_revoked" };
    if (row.state !== "approved" || !row.device_token) {
      if (Date.now() > row.expires_at) return { error: "pairing_expired" };
      return { error: "approval_pending" };
    }
    return { deviceToken: row.device_token };
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const headers = corsHeaders(request, env);
    if (!allowedOrigin(request, env)) return json({ error: "origin_not_allowed" }, 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, headers);

    const url = new URL(request.url);
    const body = await readBody(request);
    if (!body) return json({ error: "invalid_json_body" }, 400, headers);

    try {
      if (url.pathname === "/api/pair/start") {
        const pairId = randomHex(16);
        const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 100_000_000).padStart(8, "0");
        const browserSecret = randomHex();
        const expiresAt = Date.now() + 5 * 60 * 1000;
        const session = env.PAIRINGS.getByName(pairId);
        session.start(await sha256(code), await sha256(browserSecret), expiresAt);
        return json({ pairId, code, browserSecret, expiresAt }, 201, headers);
      }

      const pairId = requiredString(body, "pairId", 64);
      if (!pairId || !/^[a-f0-9]{32}$/.test(pairId)) return json({ error: "invalid_pair_id" }, 400, headers);
      const session = env.PAIRINGS.getByName(pairId);

      if (url.pathname === "/api/pair/claim") {
        const code = requiredString(body, "code", 8);
        const deviceName = requiredString(body, "deviceName", 80);
        if (!code || !/^\d{8}$/.test(code) || !deviceName) return json({ error: "invalid_claim" }, 400, headers);
        const result = await session.claim(await sha256(code), deviceName);
        if ("error" in result) return json({ error: result.error }, 400, headers);
        return json(result, 200, headers);
      }

      if (url.pathname === "/api/pair/status") {
        const browserSecret = requiredString(body, "browserSecret", 128);
        if (!browserSecret) return json({ error: "missing_browser_secret" }, 400, headers);
        const result = session.status(await sha256(browserSecret));
        return "error" in result ? json({ error: result.error }, 401, headers) : json(result, 200, headers);
      }

      if (url.pathname === "/api/pair/revoke") {
        const browserSecret = requiredString(body, "browserSecret", 128);
        if (!browserSecret) return json({ error: "missing_browser_secret" }, 400, headers);
        const result = session.revoke(await sha256(browserSecret));
        return "error" in result ? json({ error: result.error }, 401, headers) : json(result, 200, headers);
      }

      if (url.pathname === "/api/pair/approve") {
        const browserSecret = requiredString(body, "browserSecret", 128);
        if (!browserSecret) return json({ error: "missing_browser_secret" }, 400, headers);
        const result = session.approve(await sha256(browserSecret));
        return "error" in result ? json({ error: result.error }, 400, headers) : json(result, 200, headers);
      }

      if (url.pathname === "/api/pair/complete") {
        const claimSecret = requiredString(body, "claimSecret", 128);
        if (!claimSecret) return json({ error: "missing_claim_secret" }, 400, headers);
        const result = await session.complete(claimSecret);
        return "error" in result ? json({ error: result.error }, 401, headers) : json(result, 200, headers);
      }

      return json({ error: "not_found" }, 404, headers);
    } catch {
      return json({ error: "internal_error" }, 500, headers);
    }
  },
};
