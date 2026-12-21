import { DurableObject } from "cloudflare:workers";

interface Env {
  PAIRINGS: DurableObjectNamespace<PairingSession>;
  PAIRING_INDEX: DurableObjectNamespace<PairingDirectory>;
  ALLOWED_ORIGINS?: string;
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
  async authenticateDevice(token: string) {
    const row = this.ctx.storage.sql.exec<PairRecord>("SELECT * FROM pairing WHERE id=1").toArray()[0];
    if (!row || row.state !== "paired" || !row.device_token_hash || !equal(row.device_token_hash,await hash(token))) return { error:"device_revoked_or_invalid" };
    return { connected:true, deviceName:row.device_name };
  }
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
    if (request.method !== "POST") return json({error:"method_not_allowed"},405,headers);
    const path = new URL(request.url).pathname, b = await bodyOf(request);
    if (!b) return json({error:"invalid_json_body"},400,headers);
    try {
      if (path === "/api/pair/start") {
        const pairId=randomHex(16), code=String(crypto.getRandomValues(new Uint32Array(1))[0]%100000000).padStart(8,"0");
        const browserSecret=randomHex(), expiresAt=Date.now()+4*60*60*1000;
        const session=env.PAIRINGS.getByName(pairId);
        session.start(await hash(code),await hash(browserSecret),expiresAt);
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
        const result=session.revoke(secretHash);
        return "error" in result ? json(result,401,headers) : json(result,200,headers);
      }
      return json({error:"not_found"},404,headers);
    } catch { return json({error:"internal_error"},500,headers); }
  }
};
