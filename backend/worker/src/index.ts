import { DurableObject } from "cloudflare:workers";

interface Env {
  PAIRINGS: DurableObjectNamespace<PairingSession>;
  PAIRING_INDEX: DurableObjectNamespace<PairingDirectory>;
  ALLOWED_ORIGINS?: string;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  TURN_ANALYTICS_API_TOKEN?: string;
  TURN_USAGE_ACCOUNT_ID?: string;
}
type PairState = "waiting" | "paired" | "revoked";
interface PairRecord { [key: string]: string | number | null;
  id: number; code_hash: string; browser_hash: string; device_name: string | null;
  device_token_hash: string | null; state: PairState; expires_at: number;
}
const json = (data: unknown, status = 200, headers: HeadersInit = {}) => {
  const h = new Headers(headers); h.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status, headers: h });
};
const randomHex = (bytes = 32) => {
  const b = new Uint8Array(bytes); crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
};
async function hash(value: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(d), x => x.toString(16).padStart(2, "0")).join("");
}
function equal(a: string, b: string) {
  if (a.length !== b.length) return false;
  let n = 0; for (let i = 0; i < a.length; i++) n |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return n === 0;
}
function cors(request: Request, env: Env): HeadersInit {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map(x => x.trim()).filter(Boolean);
  return { "access-control-allow-origin": origin && allowed.includes(origin) ? origin : "null",
    "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "Content-Type",
    "access-control-max-age": "600", "vary": "Origin" };
}
async function bodyOf(request: Request): Promise<Record<string, unknown> | null> {
  try { const v: unknown = await request.json(); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
}
function str(b: Record<string, unknown>, k: string, max = 256): string | null {
  const v = b[k]; return typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
}
export class PairingDirectory extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS codes (code_hash TEXT PRIMARY KEY, pair_id TEXT NOT NULL, expires_at INTEGER NOT NULL)"); });
  }
  async fetch(request: Request): Promise<Response> {
    const b = await bodyOf(request); if (!b) return json({ error: "invalid_body" }, 400);
    if (b.action === "put" && typeof b.codeHash === "string" && typeof b.pairId === "string" && typeof b.expiresAt === "number") {
      this.ctx.storage.sql.exec("DELETE FROM codes WHERE expires_at < ?", Date.now());
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO codes (code_hash,pair_id,expires_at) VALUES (?,?,?)", b.codeHash,b.pairId,b.expiresAt);
      return json({ ok: true });
    }
    if (b.action === "consume" && typeof b.codeHash === "string") {
      const row = this.ctx.storage.sql.exec<{pair_id:string;expires_at:number}>("SELECT pair_id,expires_at FROM codes WHERE code_hash = ?", b.codeHash).toArray()[0];
      if (!row || row.expires_at < Date.now()) {
        this.ctx.storage.sql.exec("DELETE FROM codes WHERE code_hash = ?", b.codeHash);
        return json({ error: "invalid_or_expired_code" }, 404);
      }
      this.ctx.storage.sql.exec("DELETE FROM codes WHERE code_hash = ?", b.codeHash);
      return json({ pairId: row.pair_id });
    }
    return json({ error: "not_found" }, 404);
  }
}
export class PairingSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS pairing (
        id INTEGER PRIMARY KEY CHECK (id=1), code_hash TEXT NOT NULL, browser_hash TEXT NOT NULL,
        device_name TEXT, device_token_hash TEXT, state TEXT NOT NULL, expires_at INTEGER NOT NULL
      )`); });
  }
  start(codeHash: string, browserHash: string, expiresAt: number) {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO pairing (id,code_hash,browser_hash,state,expires_at) VALUES (1,?,?,'waiting',?)",codeHash,browserHash,expiresAt);
  }
  async claim(codeHash: string, deviceName: string) {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id=1").toArray()[0];
    if (!row || row.expires_at < Date.now() || row.state !== "waiting" || !equal(row.code_hash,codeHash)) return { error:"invalid_or_expired_code" };
    const token = randomHex(32);
    this.ctx.storage.sql.exec("UPDATE pairing SET state='paired',device_name=?,device_token_hash=? WHERE id=1 AND state='waiting'",deviceName,await hash(token));
    const fresh = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id=1").toArray()[0];
    if (!fresh || fresh.state !== "paired" || !equal(fresh.device_token_hash ?? "", await hash(token))) return { error:"code_already_used" };
    return { deviceToken: token, deviceName };
  }
  async status(secretHash: string) {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id=1").toArray()[0];
    if (!row || !equal(row.browser_hash,secretHash)) return { error:"unauthorized" };
    if (row.state === "waiting" && row.expires_at < Date.now()) return { error:"pairing_expired" };
    return { state:row.state, deviceName:row.device_name, expiresAt:row.expires_at };
  }
  private turnCredentialPromise: Promise<{ iceServers?: unknown[]; expiresAt?: number; mode?: string; error?: string }> | null = null;
  async iceConfig(role: string, credential: string, pairId: string): Promise<{ iceServers?: unknown[]; expiresAt?: number; mode?: string; error?: string }> {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id=1").toArray()[0];
    if (!row || row.state !== "paired") return { error: "device_not_paired" };
    const suppliedHash = await hash(credential);
    const expectedHash = role === "browser" ? row.browser_hash : role === "device" ? (row.device_token_hash ?? "") : "";
    if (!expectedHash || !equal(expectedHash, suppliedHash)) return { error: "unauthorized" };
    if (!this.env.TURN_KEY_ID || !this.env.TURN_KEY_API_TOKEN ||
        !this.env.TURN_ANALYTICS_API_TOKEN || !this.env.TURN_USAGE_ACCOUNT_ID) {
      // No TURN account or billing setup: use public STUN only. STUN discovers
      // direct paths; it never relays media or creates TURN usage charges.
      return {
        mode: "stun-only",
        iceServers: [
          { urls: "stun:stun.cloudflare.com:3478" },
          { urls: "stun:stun.l.google.com:19302" }
        ]
      };
    }

    if (!this.turnCredentialPromise) {
      this.turnCredentialPromise = (async () => {
        const now = Date.now();
        // Fail closed: do not issue or reuse relay credentials unless current-month
        // TURN egress can be checked successfully.
        const accountId = this.env.TURN_USAGE_ACCOUNT_ID!;
        if (!/^[a-f0-9]{32}$/i.test(accountId)) return { error: "turn_usage_unavailable" };
        const monthStart = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)).toISOString();
        const monthEnd = new Date(now).toISOString();
        const usageQuery = `query {
          viewer {
            accounts(filter: { accountTag: "${accountId}" }) {
              callsTurnUsageAdaptiveGroups(
                limit: 1
                filter: { date_geq: "${monthStart}", date_leq: "${monthEnd}" }
              ) {
                sum { egressBytes }
              }
            }
          }
        }`;
        let usedBytes: number;
        try {
          const analytics = await fetch("https://api.cloudflare.com/client/v4/graphql", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.env.TURN_ANALYTICS_API_TOKEN}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ query: usageQuery })
          });
          if (!analytics.ok) return { error: "turn_usage_unavailable" };
          const report = await analytics.json() as {
            errors?: unknown[];
            data?: { viewer?: { accounts?: Array<{ callsTurnUsageAdaptiveGroups?: Array<{ sum?: { egressBytes?: number | string } }> }> } };
          };
          if (report.errors?.length) return { error: "turn_usage_unavailable" };
          const accounts = report.data?.viewer?.accounts;
          if (!accounts?.length) return { error: "turn_usage_unavailable" };
          const usageGroups = accounts[0].callsTurnUsageAdaptiveGroups;
          if (!usageGroups) return { error: "turn_usage_unavailable" };
          const rawUsage = usageGroups.length === 0 ? 0 : usageGroups[0]?.sum?.egressBytes;
          if (rawUsage === undefined || rawUsage === null) return { error: "turn_usage_unavailable" };
          usedBytes = Number(rawUsage);
          if (!Number.isFinite(usedBytes) || usedBytes < 0) return { error: "turn_usage_unavailable" };
        } catch {
          return { error: "turn_usage_unavailable" };
        }

        // Cloudflare bills TURN egress. Stop well before the 1,000 GB free tier.
        const safeLimitBytes = 900 * 1_000_000_000;
        if (usedBytes >= safeLimitBytes) return { error: "turn_quota_reached" };

        const saved = await this.ctx.storage.get<{ iceServers: unknown[]; expiresAt: number }>("cloudflareTurnIceServers");
        if (saved && saved.expiresAt > now + 30_000) return saved;

        // Short-lived credentials reduce the window in which a cached credential
        // can continue creating new relay allocations after the safety limit trips.
        const credentialTtlSeconds = 900;
        const response = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(this.env.TURN_KEY_ID!)}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.env.TURN_KEY_API_TOKEN}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ ttl: credentialTtlSeconds, customIdentifier: "webphone-" + pairId })
          }
        );
        if (!response.ok) {
          console.error("[webphone-turn] credential generation failed", { status: response.status });
          return { error: "turn_credential_generation_failed" };
        }
        const payload = await response.json() as { iceServers?: unknown[] };
        if (!Array.isArray(payload.iceServers) || payload.iceServers.length === 0) {
          return { error: "turn_ice_config_invalid" };
        }
        const result = { iceServers: payload.iceServers, expiresAt: now + credentialTtlSeconds * 1000 };
        await this.ctx.storage.put("cloudflareTurnIceServers", result);
        return result;
      })().finally(() => { this.turnCredentialPromise = null; });
    }
    return this.turnCredentialPromise;
  }
  async authenticateDevice(token: string) {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id=1").toArray()[0];
    if (!row || row.state !== "paired" || !row.device_token_hash || !equal(row.device_token_hash,await hash(token))) return { error:"device_revoked_or_invalid" };
    return { connected:true, deviceName:row.device_name };
  }
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "websocket_upgrade_required" }, 426);
    const url = new URL(request.url);
    const role = url.searchParams.get("role");
    const credential = url.searchParams.get("credential");
    if ((role !== "browser" && role !== "device") || !credential || credential.length > 128) return json({ error: "invalid_signal_credentials" }, 401);
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id=1").toArray()[0];
    if (!row || row.state !== "paired") return json({ error: "device_not_paired" }, 401);
    const supplied = await hash(credential);
    const expected = role === "browser" ? row.browser_hash : (row.device_token_hash ?? "");
    if (!expected || !equal(expected, supplied)) return json({ error: "unauthorized" }, 401);
    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (raw.length > 65536) { socket.close(1009, "Signal too large"); return; }
    let data: unknown;
    try { data = JSON.parse(raw); } catch { socket.close(1003, "Invalid JSON"); return; }
    if (!data || typeof data !== "object" || Array.isArray(data)) { socket.close(1003, "Invalid signal"); return; }
    const type = (data as Record<string, unknown>).type;
    if (type !== "offer" && type !== "answer" && type !== "ice" && type !== "ice-diagnostic" && type !== "hangup") { socket.close(1008, "Unsupported signal"); return; }
    const attachment = socket.deserializeAttachment() as { role?: string } | null;
    const targetRole = attachment?.role === "browser" ? "device" : "browser";
    const payload = JSON.stringify(data);
    for (const peer of this.ctx.getWebSockets(targetRole)) { try { peer.send(payload); } catch { peer.close(1011, "Signal delivery failed"); } }
  }

  webSocketClose(socket: WebSocket, code: number, reason: string) { try { socket.close(code, reason); } catch {} }
  revoke(secretHash: string) {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id=1").toArray()[0];
    if (!row || !equal(row.browser_hash,secretHash)) return { error:"unauthorized" };
    this.ctx.storage.sql.exec("UPDATE pairing SET state='revoked',device_token_hash=NULL WHERE id=1");
    return { ok:true };
  }
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const headers = cors(request,env), origin = request.headers.get("Origin");
    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map(x=>x.trim()).filter(Boolean);
    if (origin && !allowed.includes(origin)) return json({error:"origin_not_allowed"},403,headers);
    if (request.method === "OPTIONS") return new Response(null,{status:204,headers});
    const url = new URL(request.url), path = url.pathname;
    if (request.method === "GET" && path === "/api/stream") {
      const pairId = url.searchParams.get("pairId") ?? "", role = url.searchParams.get("role") ?? "", credential = url.searchParams.get("credential") ?? "";
      if (!/^[a-f0-9]{32}$/.test(pairId) || (role !== "browser" && role !== "device") || !credential) return json({error:"invalid_signal_credentials"},400,headers);
      const internal = new Request("https://pairing-session/signal?role=" + encodeURIComponent(role) + "&credential=" + encodeURIComponent(credential), request);
      return env.PAIRINGS.getByName(pairId).fetch(internal);
    }
    if (request.method !== "POST") return json({error:"method_not_allowed"},405,headers);
    const b = await bodyOf(request);
    if (!b) return json({error:"invalid_json_body"},400,headers);
    try {
      if (path === "/api/pair/start") {
        const pairId=randomHex(16), code=String(crypto.getRandomValues(new Uint32Array(1))[0]%100000000).padStart(8,"0");
        const browserSecret=randomHex(), expiresAt=Date.now()+4*60*60*1000;
        const session=env.PAIRINGS.getByName(pairId);
        await session.start(await hash(code),await hash(browserSecret),expiresAt);
        const index=env.PAIRING_INDEX.getByName("global");
        await index.fetch("https://index/put",{method:"POST",body:JSON.stringify({action:"put",codeHash:await hash(code),pairId,expiresAt})});
        return json({pairId,code,browserSecret,expiresAt},201,headers);
      }
      if (path === "/api/pair/claim") {
        const code=str(b,"code",8), deviceName=str(b,"deviceName",80);
        if (!code || !/^\d{8}$/.test(code) || !deviceName) return json({error:"invalid_claim"},400,headers);
        const index=env.PAIRING_INDEX.getByName("global");
        const lookup=await index.fetch("https://index/consume",{method:"POST",body:JSON.stringify({action:"consume",codeHash:await hash(code)})});
        const found=await lookup.json() as {pairId?:string};
        if (!lookup.ok || !found.pairId) return json({error:"invalid_or_expired_code"},400,headers);
        const result=await env.PAIRINGS.getByName(found.pairId).claim(await hash(code),deviceName);
        return "error" in result ? json(result,400,headers) : json({ ...result, pairId: found.pairId },200,headers);
      }
      if (path === "/api/ice-config") {
        const pairId = str(b, "pairId", 64);
        const role = str(b, "role", 16);
        const credential = str(b, "credential", 128);
        if (!pairId || !/^[a-f0-9]{32}$/.test(pairId) || !credential || (role !== "browser" && role !== "device")) {
          return json({ error: "invalid_ice_credentials" }, 400, headers);
        }
        const result = await env.PAIRINGS.getByName(pairId).iceConfig(role, credential, pairId) as
          | { error: string }
          | { iceServers: unknown[]; expiresAt?: number; mode?: string };
        if ("error" in result) {
          const status = result.error === "unauthorized" ? 401 : result.error === "device_not_paired" ? 409 : result.error === "turn_quota_reached" ? 429 : (result.error === "turn_not_configured" || result.error === "turn_usage_unavailable") ? 503 : 502;
          return json({ error: result.error }, status, headers);
        }
        return json({ iceServers: result.iceServers, expiresAt: result.expiresAt, mode: result.mode ?? "turn" }, 200, headers);
      }
      if (path === "/api/device/connect") {
        const token=str(b,"deviceToken",128), pairId=str(b,"pairId",64);
        if (!token || !pairId || !/^[a-f0-9]{32}$/.test(pairId)) return json({error:"invalid_device_credentials"},400,headers);
        const result=await env.PAIRINGS.getByName(pairId).authenticateDevice(token);
        return "error" in result ? json(result,401,headers) : json(result,200,headers);
      }
      const pairId=str(b,"pairId",64), secret=str(b,"browserSecret",128);
      if (!pairId || !/^[a-f0-9]{32}$/.test(pairId) || !secret) return json({error:"invalid_pair_credentials"},400,headers);
      const session=env.PAIRINGS.getByName(pairId), secretHash=await hash(secret);
      if (path === "/api/pair/status") {
        const result=await session.status(secretHash);
        return "error" in result ? json(result,401,headers) : json(result,200,headers);
      }
      if (path === "/api/pair/revoke") {
        const result=await session.revoke(secretHash);
        return "error" in result ? json(result,401,headers) : json(result,200,headers);
      }
      return json({error:"not_found"},404,headers);
    } catch (error) {
      console.error("[webphone-pairing] request failed", { path, error: error instanceof Error ? error.stack ?? error.message : String(error) });
      return json({error:"internal_error"},500,headers);
    }
  }
};
