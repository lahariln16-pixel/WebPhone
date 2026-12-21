import { useEffect, useRef, useState } from "react";
import { Check, Copy, LoaderCircle, LockKeyhole, Smartphone, X } from "lucide-react";

type PairStart = { pairId: string; code: string; browserSecret: string; expiresAt: number };
type PairStatus = { state: "waiting" | "claimed" | "approved"; deviceName: string | null; expiresAt: number };
type Props = { onClose: () => void; onPaired: (name: string) => void };

const savedApi = () => localStorage.getItem("webphone-pairing-api") ?? "";
const explainError = (value: unknown) => {
  const code = value && typeof value === "object" && "error" in value ? String((value as {error: unknown}).error) : "";
  const messages: Record<string, string> = {
    pairing_expired: "This pairing code expired. Start a new session.",
    pairing_unavailable: "This pairing session is no longer available.",
    too_many_attempts: "Too many incorrect attempts. Start a new session.",
    invalid_code: "The code was not accepted. Check it and try again.",
    origin_not_allowed: "This dashboard origin is not allowed by the Worker. Update ALLOWED_ORIGINS in Cloudflare.",
  };
  return messages[code] ?? (code ? code.replaceAll("_", " ") : "Could not reach the pairing service. Check the Worker URL and deployment.");
};

export default function PairingDialog({ onClose, onPaired }: Props) {
  const [apiUrl, setApiUrl] = useState(savedApi());
  const [session, setSession] = useState<PairStart | null>(() => {
    try { const saved = localStorage.getItem("webphone-pair-session"); return saved ? { ...JSON.parse(saved) as Omit<PairStart, "code">, code: "" } : null; } catch { return null; }
  });
  const [status, setStatus] = useState<PairStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const timer = useRef<number | undefined>(undefined);

  const request = async (path: string, body: Record<string, string>) => {
    const base = apiUrl.trim().replace(/\/+$/, "");
    if (!base || !/^https?:\/\//i.test(base)) throw new Error("Enter the deployed Worker URL, including https://.");
    const response = await fetch(base + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await response.json() as Record<string, unknown>;
    if (!response.ok) throw new Error(explainError(data));
    return data;
  };

  const start = async () => {
    setBusy(true); setError(""); setStatus(null); setSession(null);
    try {
      localStorage.setItem("webphone-pairing-api", apiUrl.trim().replace(/\/+$/, ""));
      const data = await request("/api/pair/start", {}) as unknown as PairStart;
      localStorage.setItem("webphone-pair-session", JSON.stringify({ pairId: data.pairId, browserSecret: data.browserSecret, expiresAt: data.expiresAt }));
      setSession(data);
    } catch (e) { setError(e instanceof Error ? e.message : "Pairing could not start."); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (!session) return;
    const poll = async () => {
      try {
        const next = await request("/api/pair/status", { pairId: session.pairId, browserSecret: session.browserSecret }) as unknown as PairStatus;
        setStatus(next);
        if (next.state === "approved" && next.deviceName && session.code) {
          window.clearInterval(timer.current);
          localStorage.setItem("webphone-paired-device", JSON.stringify({ pairId: session.pairId, browserSecret: session.browserSecret, deviceName: next.deviceName, apiUrl: apiUrl.trim().replace(/\/+$/, "") }));
          onPaired(next.deviceName);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Pairing status could not be checked.");
        window.clearInterval(timer.current);
      }
    };
    void poll();
    timer.current = window.setInterval(() => void poll(), 2000);
    return () => window.clearInterval(timer.current);
  }, [session]);

  useEffect(() => {
    if (!session) return;
    const tick = () => setSeconds(Math.max(0, Math.ceil((session.expiresAt - Date.now()) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [session]);

  const approve = async () => {
    if (!session || !status?.deviceName) return;
    setBusy(true); setError("");
    try {
      await request("/api/pair/approve", { pairId: session.pairId, browserSecret: session.browserSecret });
      setStatus({ ...status, state: "approved" });
      localStorage.setItem("webphone-paired-device", JSON.stringify({ pairId: session.pairId, browserSecret: session.browserSecret, deviceName: status.deviceName, apiUrl: apiUrl.trim().replace(/\/+$/, "") }));
      onPaired(status.deviceName);
    } catch (e) { setError(e instanceof Error ? e.message : "Approval failed."); }
    finally { setBusy(false); }
  };

  const disconnect = async () => {
    if (!session) return;
    setBusy(true); setError("");
    try { await request("/api/pair/revoke", { pairId: session.pairId, browserSecret: session.browserSecret });
      localStorage.removeItem("webphone-pair-session"); localStorage.removeItem("webphone-paired-device"); onPaired(""); onClose();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not revoke this device."); }
    finally { setBusy(false); }
  };

  const copyCode = async () => {
    if (!session) return;
    try { await navigator.clipboard.writeText(session.code); setCopied(true); window.setTimeout(() => setCopied(false), 1500); }
    catch { setError("Clipboard access was blocked. Select and copy the code manually."); }
  };

  return <div className="dialog-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="pair-dialog" role="dialog" aria-modal="true" aria-labelledby="pair-title">
      <button className="icon-btn pair-close" onClick={onClose} aria-label="Close pairing"><X size={19}/></button>
      <div className="pair-symbol"><Smartphone size={23}/></div>
      <div className="eyebrow">SECURE DEVICE HANDSHAKE</div>
      <h2 id="pair-title">Connect your Android.</h2>
      <p className="pair-intro">Create a short-lived code, then enter it in the WebPhone companion app. Nothing connects until you approve the device here.</p>
      <label className="pair-label" htmlFor="worker-url">PAIRING WORKER URL</label>
      <input id="worker-url" className="pair-input" value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} placeholder="https://webphone-pairing.your-subdomain.workers.dev"/>
      {!session ? <button className="primary-btn pair-start" disabled={busy || !apiUrl.trim()} onClick={() => void start()}>{busy ? <LoaderCircle className="spin" size={16}/> : <LockKeyhole size={16}/>} Generate secure pairing code</button> : <>
        {session.code ? <div className="pair-code-wrap"><span>ONE-TIME PAIRING CODE</span><div className="pair-code">{session.code}</div><button className="copy-code" onClick={() => void copyCode()}><Copy size={14}/>{copied ? "Copied" : "Copy code"}</button><small>Expires in {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2,"0")}</small></div> : null}
        <div className={`pair-state ${status?.state === "claimed" || status?.state === "approved" ? "claimed" : ""}`}><span className="pair-state-dot"/><div><b>{status?.state === "approved" ? "Device paired" : status?.state === "claimed" ? "Phone is requesting access" : "Waiting for your phone"}</b><span>{status?.state === "approved" ? `${status.deviceName ?? "Your phone"} is remembered. You will not need to pair again.` : status?.state === "claimed" ? `${status.deviceName ?? "Your device"} wants to pair with this browser.` : "Open WebPhone on Android and enter the code above."}</span></div></div>
        {status?.state === "claimed" && <button className="primary-btn pair-start" disabled={busy} onClick={() => void approve()}>{busy ? <LoaderCircle className="spin" size={16}/> : <Check size={16}/>} Approve this device</button>}
        {status?.state === "approved" ? <button className="pair-reset" disabled={busy} onClick={() => void disconnect()}>Disconnect and revoke this device</button> : <button className="pair-reset" onClick={() => { localStorage.removeItem("webphone-pair-session"); setSession(null); setStatus(null); setError(""); }}>Generate a new code</button>}
      </>}
      {error && <div className="pair-error">{error}</div>}
      <div className="pair-privacy"><LockKeyhole size={13}/> The code expires after five minutes. Approval is always manual.</div>
    </section>
  </div>;
}
