import { useEffect, useRef, useState, type FormEvent, type PointerEvent } from "react";
import { Monitor, Play, Square, Wifi, MousePointer2, ArrowLeft, Home, Layers, Bell, SlidersHorizontal } from "lucide-react";

type SavedDevice = { pairId: string; browserSecret: string; apiUrl: string; deviceName: string };
type PointerStart = { x: number; y: number; at: number; pointerId: number };
type SharedFile = { id: string; name: string; mimeType: string; size: number; modified: number; directory: boolean };
type PhoneApp = { packageName: string; label: string };
type AppUsage = { packageName: string; label: string; foregroundMs: number; lastUsed: number };
type DeviceStatus = { manufacturer: string; model: string; androidVersion: string; batteryPercent: number; batteryStatus: string; batteryHealth: string; temperatureC: number | null; voltageMv: number | null; storageFreeBytes: number; storageTotalBytes: number };
export default function ScreenMirror() {
  const video = useRef<HTMLVideoElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const peer = useRef<RTCPeerConnection | null>(null);
  const control = useRef<RTCDataChannel | null>(null);
  const pointerStart = useRef<PointerStart | null>(null);
  const [status, setStatus] = useState("Ready to connect");
  const [iceDiagnostics, setIceDiagnostics] = useState("ICE: waiting for peer connection");
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const [listening, setListening] = useState(false);
  const [controlReady, setControlReady] = useState(false);
  const [keyboardText, setKeyboardText] = useState("");
  const [notifications, setNotifications] = useState<Array<{id:string;app:string;title:string;text:string;postedAt:number}>>([]);
  const [files, setFiles] = useState<SharedFile[]>([]);
  const [apps, setApps] = useState<PhoneApp[]>([]);
  const [appSearch, setAppSearch] = useState("");
  const [appsStatus, setAppsStatus] = useState("Connect to load installed apps.");
  const [usage, setUsage] = useState<AppUsage[]>([]);
  const [usageStatus, setUsageStatus] = useState("Usage Access is optional. Enable it in Android settings to view the last 24 hours.");
  const [deviceStatus, setDeviceStatus] = useState<DeviceStatus | null>(null);
  const [deviceStatusText, setDeviceStatusText] = useState("Connect and refresh to read device diagnostics.");
  const [folderStack, setFolderStack] = useState<Array<{ id: string | null; name: string }>>([{ id: null, name: "Shared folder" }]);
  const [fileStatus, setFileStatus] = useState("Connect and choose a shared folder on Android.");
  const [transferStatus, setTransferStatus] = useState("");
  const downloadRef = useRef<{ id: string; name: string; mimeType: string; size: number; parts: Uint8Array[]; received: number } | null>(null);
  const uploadRequestRef = useRef<string | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const pendingIce = useRef<RTCIceCandidateInit[]>([]);
  const remoteReady = useRef(false);
  const iceCandidateCounts = useRef({ local: 0, remote: 0 });

  const recoveryTimer = useRef<number | null>(null);
  const restartAttempts = useRef(0);

  const stop = () => {
    if (recoveryTimer.current !== null) window.clearTimeout(recoveryTimer.current);
    recoveryTimer.current = null;
    restartAttempts.current = 0;
    control.current?.close(); control.current = null;
    socket.current?.close(1000, "Viewer disconnected");
    peer.current?.close();
    pendingIce.current = []; remoteReady.current = false;
    if (video.current) video.current.srcObject = null;
    socket.current = null; peer.current = null;
    setConnected(false); setListening(false); setControlReady(false);
    setStatus("Viewer disconnected · screen sharing remains active on Android");
  };

  const restartIce = async (pc: RTCPeerConnection, ws: WebSocket) => {
    if (pc !== peer.current || ws !== socket.current || ws.readyState !== WebSocket.OPEN) return;
    if (restartAttempts.current >= 2) {
      setStatus("Media connection interrupted · reconnect the viewer or check network/TURN");
      return;
    }
    restartAttempts.current += 1;
    setStatus("Media connection unstable · attempting recovery " + restartAttempts.current + "/2…");
    try {
      // Queue remote ICE candidates until the matching restart answer is installed.
      remoteReady.current = false;
      pc.restartIce();
      const offer = await pc.createOffer({ iceRestart: true });
      if (pc !== peer.current || ws !== socket.current || ws.readyState !== WebSocket.OPEN) return;
      await pc.setLocalDescription(offer);
      ws.send(JSON.stringify({ type: "offer", sdp: offer.sdp }));
    } catch (e) {
      setStatus("ICE recovery failed · " + (e instanceof Error ? e.message : "try reconnecting"));
    }
  };

  const connect = () => {
    setError("");
    let saved: SavedDevice | null = null;
    try { saved = JSON.parse(localStorage.getItem("webphone-paired-device") ?? "null") as SavedDevice | null; } catch {}
    if (!saved?.pairId || !saved.browserSecret || !saved.apiUrl) {
      setError("Pair an Android phone first, then return here.");
      return;
    }
    const wsBase = saved.apiUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
    const ws = new WebSocket(`${wsBase}/api/stream?pairId=${encodeURIComponent(saved.pairId)}&role=browser&credential=${encodeURIComponent(saved.browserSecret)}`);
    socket.current = ws;
    setListening(true);
    setStatus("Waiting for the phone's screen-sharing session…");
    ws.onopen = () => setStatus("Signaling connected. Now tap START SCREEN SHARING on Android.");
    ws.onerror = () => setError("Could not connect to signaling. Check the Worker deployment and trusted pairing.");
    ws.onclose = () => { setListening(false); setConnected(false); setControlReady(false); if (peer.current) setStatus("Signaling connection closed"); };
    ws.onmessage = async (event) => {
      try {
        const message = JSON.parse(String(event.data)) as { type: string; sdp?: string; candidate?: string; sdpMid?: string; sdpMLineIndex?: number };
        if (message.type === "offer" && message.sdp) {
          peer.current?.close();
          setStatus("Getting secure TURN configuration…");
          let iceResponse: Response;
          try {
            iceResponse = await fetch(saved.apiUrl + "/api/ice-config", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ pairId: saved.pairId, role: "browser", credential: saved.browserSecret })
            });
          } catch {
            setStatus("Could not reach TURN configuration service.");
            return;
          }
          const icePayload = await iceResponse.json().catch(() => ({})) as { iceServers?: RTCIceServer[]; error?: string; mode?: string };
          if (!iceResponse.ok || !Array.isArray(icePayload.iceServers) || icePayload.iceServers.length === 0) {
            setStatus(icePayload.error === "turn_quota_reached"
              ? "TURN relay paused · 900 GB monthly safety limit reached."
              : icePayload.error === "turn_usage_unavailable"
                ? "TURN relay paused · usage check unavailable (fail-safe)."
                : "TURN setup failed · " + (icePayload.error || "ICE configuration unavailable"));
            return;
          }
          if (icePayload.mode === "stun-only") setStatus("Direct connection · STUN only (no relay or billing)");
          else setStatus("TURN relay configuration ready · negotiating…");
          const pc = new RTCPeerConnection({ iceServers: icePayload.iceServers });
          iceCandidateCounts.current = { local: 0, remote: 0 };
          setIceDiagnostics("ICE: gathering local candidates…");
          peer.current = pc;
          pc.ontrack = (trackEvent) => {
            if (video.current) {
              video.current.srcObject = trackEvent.streams[0];
              void video.current.play().catch(() => {});
            }
            setConnected(true); setStatus("Live screen connected");
          };
          pc.ondatachannel = (dataEvent) => {
            if (dataEvent.channel.label !== "webphone-control") { dataEvent.channel.close(); return; }
            control.current = dataEvent.channel;
            dataEvent.channel.onopen = () => { setControlReady(true); setStatus("Live · remote touch ready"); };
            dataEvent.channel.onmessage = (messageEvent) => {
              try {
                const message = JSON.parse(String(messageEvent.data)) as { type: string; requestId?: string; items?: SharedFile[]; error?: string };
                if (message.type === "device_status_result") {
                  const result = message as typeof message & DeviceStatus;
                  setDeviceStatus(result);
                  setDeviceStatusText("Device status updated just now.");
                } else if (message.type === "device_status_error") {
                  setDeviceStatusText(message.error || "Could not read device status.");
                } else if (message.type === "apps_list_result") {
                  const result = message as typeof message & { apps?: PhoneApp[] };
                  setApps(Array.isArray(result.apps) ? result.apps : []);
                  setAppsStatus((result.apps?.length ?? 0) + " launchable apps found");
                } else if (message.type === "apps_error") {
                  setAppsStatus(message.error || "Could not list apps.");
                } else if (message.type === "app_launch_result") {
                  const result = message as typeof message & { success?: boolean; packageName?: string; error?: string };
                  setAppsStatus(result.success ? "Launch request sent." : (result.error || "App launch failed."));
                } else if (message.type === "usage_stats_result") {
                  const result = message as typeof message & { items?: AppUsage[] };
                  setUsage(Array.isArray(result.items) ? result.items : []);
                  setUsageStatus("Top app usage · last 24 hours");
                } else if (message.type === "usage_stats_error") {
                  setUsageStatus(message.error || "Could not read app usage.");
                } else if (message.type === "phone_notification") {
                  const notice = message as {app?:string;title?:string;text?:string;postedAt?:number};
                  setNotifications(current => [{id:crypto.randomUUID(),app:notice.app || "Android",title:notice.title || "Notification",text:notice.text || "",postedAt:notice.postedAt || Date.now()},...current].slice(0,30));
                } else if (message.type === "files_list") {
                  setFiles(Array.isArray(message.items) ? message.items : []);
                  setFileStatus(String(message.items?.length ?? 0) + " items in the shared folder");
                } else if (message.type === "files_error") {
                  setFileStatus(message.error || "Could not read the shared folder.");
                } else if (message.type === "file_download_start") {
                  const start = message as typeof message & { name: string; mimeType: string; size: number };
                  if (start.size < 0 || start.size > 8 * 1024 * 1024) throw new Error("File exceeds the 8 MB transfer limit.");
                  downloadRef.current = { id: start.requestId || "", name: start.name, mimeType: start.mimeType, size: start.size, parts: [], received: 0 };
                  setTransferBusy(true); setTransferStatus("Downloading " + start.name + " · 0%");
                } else if (message.type === "file_download_chunk") {
                  const part = downloadRef.current;
                  const data = (message as { data?: string }).data;
                  if (part && part.id === message.requestId && data) {
                    const raw = atob(data);
                    const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
                    part.parts.push(bytes); part.received += bytes.length;
                    setTransferStatus("Downloading " + part.name + " · " + Math.min(100, Math.round(part.received / Math.max(1, part.size) * 100)) + "%");
                  }
                } else if (message.type === "file_download_end") {
                  const part = downloadRef.current;
                  if (part && part.id === message.requestId && part.received === part.size) {
                    const blob = new Blob(part.parts, { type: part.mimeType || "application/octet-stream" });
                    const url = URL.createObjectURL(blob);
                    const anchor = document.createElement("a"); anchor.href = url; anchor.download = part.name; anchor.click();
                    setTimeout(() => URL.revokeObjectURL(url), 30000);
                    setTransferStatus("Downloaded " + part.name);
                  } else setTransferStatus("Download incomplete. Please retry.");
                  downloadRef.current = null; setTransferBusy(false);
                  refreshFiles();
                } else if (message.type === "file_upload_ready") {
                  setTransferStatus("Phone is ready to receive the upload.");
                } else if (message.type === "file_upload_complete") {
                  setTransferStatus("Uploaded " + (message as {name?:string}).name);
                  uploadRequestRef.current = null; setTransferBusy(false); refreshFiles();
                } else if (message.type === "file_transfer_error") {
                  setTransferStatus(message.error || "File transfer failed.");
                  downloadRef.current = null; uploadRequestRef.current = null; setTransferBusy(false);
                } else if (message.type === "file_transfer_cancelled") {
                  downloadRef.current = null; uploadRequestRef.current = null; setTransferBusy(false);
                  setTransferStatus("Transfer cancelled.");
                }
              } catch { setFileStatus("Received an unreadable file response."); }
            };
            dataEvent.channel.onclose = () => setControlReady(false);
            dataEvent.channel.onerror = () => { setControlReady(false); setError("Remote-control data channel failed."); };
          };
          pc.onicecandidate = (iceEvent) => {
            if (iceEvent.candidate) {
              iceCandidateCounts.current.local += 1;
              setIceDiagnostics("ICE " + pc.iceConnectionState + " · local candidates " + iceCandidateCounts.current.local + " · remote candidates " + iceCandidateCounts.current.remote);
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: "ice", candidate: iceEvent.candidate.candidate, sdpMid: iceEvent.candidate.sdpMid, sdpMLineIndex: iceEvent.candidate.sdpMLineIndex }));
              }
            } else {
              setIceDiagnostics("ICE gathering complete · local candidates " + iceCandidateCounts.current.local + " · remote candidates " + iceCandidateCounts.current.remote);
            }
          };
          pc.oniceconnectionstatechange = () => {
            setIceDiagnostics("ICE " + pc.iceConnectionState + " · local candidates " + iceCandidateCounts.current.local + " · remote candidates " + iceCandidateCounts.current.remote);
          };
          pc.onconnectionstatechange = () => {
            if (pc.connectionState === "connected") {
              if (recoveryTimer.current !== null) window.clearTimeout(recoveryTimer.current);
              recoveryTimer.current = null;
              restartAttempts.current = 0;
              setConnected(true);
              setStatus("Live screen connected");
            } else if (pc.connectionState === "failed") {
              if (recoveryTimer.current !== null) window.clearTimeout(recoveryTimer.current);
              recoveryTimer.current = window.setTimeout(() => { void restartIce(pc, ws); }, 500);
            } else if (pc.connectionState === "disconnected") {
              if (recoveryTimer.current !== null) window.clearTimeout(recoveryTimer.current);
              recoveryTimer.current = window.setTimeout(() => {
                if (pc.connectionState === "disconnected") void restartIce(pc, ws);
              }, 7000);
              setStatus("Media briefly disconnected · waiting for network recovery…");
            }
          };
          remoteReady.current = false;
          await pc.setRemoteDescription({ type: "offer", sdp: message.sdp });
          remoteReady.current = true;
          for (const candidate of pendingIce.current) await pc.addIceCandidate(candidate);
          pendingIce.current = [];
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          ws.send(JSON.stringify({ type: "answer", sdp: answer.sdp }));
          setStatus("Negotiating live video…");
        } else if (message.type === "answer" && message.sdp && peer.current) {
          remoteReady.current = false;
          await peer.current.setRemoteDescription({ type: "answer", sdp: message.sdp });
          remoteReady.current = true;
          for (const candidate of pendingIce.current) await peer.current.addIceCandidate(candidate);
          pendingIce.current = [];
          setStatus("ICE recovery answer received · checking media…");
        } else if (message.type === "ice-diagnostic") {
          const diagnostic = message as { event?: string; state?: string; localCandidates?: number; candidateSendAccepted?: boolean };
          const phoneCount = Number.isFinite(diagnostic.localCandidates) ? diagnostic.localCandidates : 0;
          setIceDiagnostics("Phone ICE " + (diagnostic.event === "gathering" ? (diagnostic.state || "gathering") : "candidate") +
            " · phone candidates " + phoneCount +
            (diagnostic.candidateSendAccepted === undefined ? "" : diagnostic.candidateSendAccepted ? " · signaling queued" : " · signaling send failed") +
            " · browser local " + iceCandidateCounts.current.local + " · browser remote " + iceCandidateCounts.current.remote);
        } else if (message.type === "ice" && message.candidate) {
          const candidate = { candidate: message.candidate, sdpMid: message.sdpMid, sdpMLineIndex: message.sdpMLineIndex };
          // Count candidates as soon as they arrive, including candidates that
          // precede the offer while they are buffered for setRemoteDescription.
          iceCandidateCounts.current.remote += 1;
          setIceDiagnostics("ICE " + (peer.current?.iceConnectionState ?? "waiting for offer") + " · local candidates " + iceCandidateCounts.current.local + " · remote candidates " + iceCandidateCounts.current.remote + (remoteReady.current ? "" : " · buffering"));
          if (peer.current && remoteReady.current) await peer.current.addIceCandidate(candidate);
          else pendingIce.current.push(candidate);
        } else if (message.type === "hangup") {
          control.current?.close(); control.current = null;
          peer.current?.close(); peer.current = null;
          pendingIce.current = []; remoteReady.current = false;
          setControlReady(false);
          if (video.current) video.current.srcObject = null;
          setConnected(false); setStatus("Phone stopped screen sharing");
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not process WebRTC signaling.");
      }
    };
  };

  const point = (event: PointerEvent<HTMLVideoElement>) => {
    const element = video.current;
    if (!element || !element.videoWidth || !element.videoHeight) return null;
    const rect = element.getBoundingClientRect();
    const scale = Math.min(rect.width / element.videoWidth, rect.height / element.videoHeight);
    const shownWidth = element.videoWidth * scale;
    const shownHeight = element.videoHeight * scale;
    const left = rect.left + (rect.width - shownWidth) / 2;
    const top = rect.top + (rect.height - shownHeight) / 2;
    const x = (event.clientX - left) / shownWidth;
    const y = (event.clientY - top) / shownHeight;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  };

  const sendGesture = (payload: Record<string, number | string>) => {
    if (control.current?.readyState === "open") control.current.send(JSON.stringify(payload));
  };

  const refreshDeviceStatus = () => {
    if (control.current?.readyState !== "open") { setDeviceStatusText("Connect the phone live session first."); return; }
    setDeviceStatusText("Reading device status…");
    sendGesture({ type: "device_status", requestId: crypto.randomUUID() });
  };
  const formatStorage = (bytes: number) => {
    if (!Number.isFinite(bytes) || bytes < 0) return "Unknown";
    const gb = bytes / (1024 * 1024 * 1024);
    return gb >= 1 ? gb.toFixed(1) + " GB" : (bytes / (1024 * 1024)).toFixed(0) + " MB";
  };

  const refreshApps = () => {
    if (control.current?.readyState !== "open") { setAppsStatus("Connect the phone live session first."); return; }
    setAppsStatus("Loading installed apps…");
    sendGesture({ type: "apps_list", requestId: crypto.randomUUID() });
  };

  const launchApp = (app: PhoneApp) => {
    if (!controlReady) return;
    setAppsStatus("Opening " + app.label + "…");
    sendGesture({ type: "app_launch", requestId: crypto.randomUUID(), packageName: app.packageName });
  };

  const refreshUsage = () => {
    if (control.current?.readyState !== "open") { setUsageStatus("Connect the phone live session first."); return; }
    setUsageStatus("Reading usage statistics…");
    sendGesture({ type: "usage_stats", requestId: crypto.randomUUID() });
  };

  const formatDuration = (ms: number) => {
    const minutes = Math.floor(ms / 60000);
    return minutes >= 60 ? Math.floor(minutes / 60) + "h " + (minutes % 60) + "m" : minutes + "m";
  };

  const refreshFiles = () => {
    if (control.current?.readyState !== "open") { setFileStatus("Connect the phone live session first."); return; }
    setFiles([]);
    setFileStatus("Reading shared folder…");
    sendGesture({ type: "files_list", requestId: crypto.randomUUID(), documentId: folderStack[folderStack.length - 1]?.id ?? "" });
  };

  const openFolder = (file: SharedFile) => {
    if (!file.directory || !controlReady) return;
    setFolderStack(current => [...current, { id: file.id, name: file.name }]);
    setFiles([]);
    setFileStatus("Opening " + file.name + "…");
    sendGesture({ type: "files_list", requestId: crypto.randomUUID(), documentId: file.id });
  };

  const goUpFolder = () => {
    if (folderStack.length <= 1 || !controlReady) return;
    const next = folderStack.slice(0, -1);
    setFolderStack(next);
    setFiles([]);
    setFileStatus("Opening " + next[next.length - 1].name + "…");
    sendGesture({ type: "files_list", requestId: crypto.randomUUID(), documentId: next[next.length - 1].id ?? "" });
  };

  const downloadFile = (file: SharedFile) => {
    if (!controlReady || file.directory) return;
    if (file.size > 8 * 1024 * 1024) { setTransferStatus("Files are limited to 8 MB per transfer."); return; }
    const requestId = crypto.randomUUID();
    if (transferBusy) return;
    downloadRef.current = { id: requestId, name: file.name, mimeType: file.mimeType, size: file.size, parts: [], received: 0 };
    setTransferBusy(true); setTransferStatus("Requesting " + file.name + "…");
    sendGesture({ type: "file_download", requestId, id: file.id, name: file.name, mimeType: file.mimeType });
  };

  const uploadFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !controlReady || transferBusy) return;
    if (file.size > 8 * 1024 * 1024) { setTransferStatus("Files are limited to 8 MB per transfer."); return; }
    const requestId = crypto.randomUUID();
    uploadRequestRef.current = requestId; setTransferBusy(true);
    try {
      setTransferStatus("Preparing " + file.name + "…");
      sendGesture({ type: "file_upload_start", requestId, name: file.name, mimeType: file.type || "application/octet-stream", size: file.size });
      const bytes = new Uint8Array(await file.arrayBuffer());
      const chunkSize = 1800;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        while (control.current?.readyState === "open" && control.current.bufferedAmount > 256 * 1024) {
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        if (uploadRequestRef.current !== requestId) throw new Error("Upload cancelled.");
        if (control.current?.readyState !== "open") throw new Error("Connection closed during upload.");
        let binary = "";
        for (const byte of bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))) binary += String.fromCharCode(byte);
        sendGesture({ type: "file_upload_chunk", requestId, data: btoa(binary) });
        setTransferStatus("Uploading " + file.name + " · " + Math.min(99, Math.round((offset + chunkSize) / Math.max(1, bytes.length) * 100)) + "%");
      }
      sendGesture({ type: "file_upload_finish", requestId });
      setTransferStatus("Finishing upload…");
    } catch (e) {
      uploadRequestRef.current = null; setTransferBusy(false);
      setTransferStatus(e instanceof Error ? e.message : "Upload failed.");
    }
  };

  const cancelTransfer = () => {
    const requestId = downloadRef.current?.id ?? uploadRequestRef.current;
    if (!requestId) return;
    sendGesture({ type: "file_cancel", requestId });
    setTransferStatus("Cancelling transfer…");
  };

  const formatSize = (size: number) => {
    if (size < 0) return "Size unavailable";
    if (size < 1024) return size + " B";
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
    return (size / (1024 * 1024)).toFixed(1) + " MB";
  };

  const sendKeyboardText = (event: FormEvent) => {
    event.preventDefault();
    const value = keyboardText;
    if (!value.trim() || value.length > 2000 || control.current?.readyState !== "open") return;
    sendGesture({ type: "text", text: value });
    setKeyboardText("");
  };

  const onPointerDown = (event: PointerEvent<HTMLVideoElement>) => {
    if (!controlReady) return;
    const p = point(event);
    if (!p) return;
    pointerStart.current = { ...p, at: Date.now(), pointerId: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const onPointerUp = (event: PointerEvent<HTMLVideoElement>) => {
    const start = pointerStart.current;
    pointerStart.current = null;
    if (!start || start.pointerId !== event.pointerId) return;
    const end = point(event);
    if (!end) return;
    if (Math.hypot(end.x - start.x, end.y - start.y) < 0.025) {
      sendGesture({ type: "tap", x: start.x, y: start.y });
    } else {
      sendGesture({ type: "swipe", x: start.x, y: start.y, x2: end.x, y2: end.y, durationMs: Math.max(120, Math.min(1200, Date.now() - start.at)) });
    }
    event.preventDefault();
  };

  useEffect(() => () => { control.current?.close(); socket.current?.close(); peer.current?.close(); }, []);
  return <section className="mirror-panel">
    <div className="mirror-heading"><div><div className="eyebrow"><span className="eyebrow-line"/> WEBRTC LIVE VIEW</div><h2>Screen mirror & control</h2><p>Connect the viewer, then approve screen sharing on Android. Enable WebPhone in Accessibility settings for touch control.</p></div><span className={connected ? "mirror-live" : "mirror-idle"}><i/>{connected ? "LIVE" : "WAITING"}</span></div>
    <div className="mirror-video">
      <video ref={video} autoPlay playsInline muted
        onPointerDown={onPointerDown} onPointerUp={onPointerUp}
        onPointerCancel={() => { pointerStart.current = null; }}
        style={{ cursor: controlReady ? "crosshair" : "default", touchAction: "none" }}/>
      {!connected && <div className="mirror-placeholder"><Monitor size={36}/><b>Your phone screen will appear here</b><span>WebRTC sends video peer-to-peer. The Worker relays signaling only.</span></div>}
    </div>
    <div className="mirror-controls">{!listening ? <button className="primary-btn" onClick={connect}><Play size={16}/> Connect viewer</button> : <button className="mirror-stop" onClick={stop}><Square size={15}/> Disconnect viewer</button>}<span><Wifi size={14}/>{status}</span></div>
    <div className="mirror-nav-controls">
      <button type="button" disabled={!controlReady} onClick={() => sendGesture({ type: "nav", action: "back" })}><ArrowLeft size={15}/> Back</button>
      <button type="button" disabled={!controlReady} onClick={() => sendGesture({ type: "nav", action: "home" })}><Home size={15}/> Home</button>
      <button type="button" disabled={!controlReady} onClick={() => sendGesture({ type: "nav", action: "recents" })}><Layers size={15}/> Recent apps</button>
      <button type="button" disabled={!controlReady} onClick={() => sendGesture({ type: "nav", action: "notifications" })}><Bell size={15}/> Notifications</button>
      <button type="button" disabled={!controlReady} onClick={() => sendGesture({ type: "nav", action: "quick_settings" })}><SlidersHorizontal size={15}/> Quick settings</button>
    </div>
    <div className="mirror-control-status"><MousePointer2 size={15}/>{controlReady ? "Remote touch and keyboard channel ready." : "Remote controls wait for the WebRTC data channel and WebPhone Accessibility permission on Android."}</div>
    <div className="mirror-control-status" role="status">{iceDiagnostics}</div>
    <form className="mirror-keyboard" onSubmit={sendKeyboardText}>
      <label htmlFor="webphone-keyboard">TYPE TO PHONE</label>
      <div>
        <input id="webphone-keyboard" value={keyboardText} onChange={event => setKeyboardText(event.target.value)} maxLength={2000} placeholder="Focus a text field on the phone, then type here…" disabled={!controlReady}/>
        <button type="submit" disabled={!controlReady || !keyboardText.trim()}>Send text</button>
      </div>
      <small>Text is sent only when you press Send. Password fields are blocked; insertion appends or replaces the selected text.</small>
    </form>
    {error && <div className="mirror-error">{error}</div>}
    <section className="phone-device-status">
      <div className="phone-device-heading"><div><label>DEVICE HEALTH</label><p>{deviceStatusText}</p></div><button type="button" onClick={refreshDeviceStatus} disabled={!controlReady}>Refresh status</button></div>
      {deviceStatus ? <div className="phone-device-grid">
        <div className="phone-device-card phone-device-wide"><small>DEVICE</small><b>{deviceStatus.manufacturer} {deviceStatus.model}</b><span>Android {deviceStatus.androidVersion}</span></div>
        <div className="phone-device-card"><small>BATTERY</small><b>{deviceStatus.batteryPercent >= 0 ? deviceStatus.batteryPercent + "%" : "Unknown"}</b><span>{deviceStatus.batteryStatus}</span></div>
        <div className="phone-device-card"><small>BATTERY HEALTH</small><b>{deviceStatus.batteryHealth}</b><span>{deviceStatus.temperatureC == null ? "Temperature unavailable" : deviceStatus.temperatureC.toFixed(1) + "°C"}</span></div>
        <div className="phone-device-card"><small>APP STORAGE FREE</small><b>{formatStorage(deviceStatus.storageFreeBytes)}</b><span>of {formatStorage(deviceStatus.storageTotalBytes)}</span></div>
        <div className="phone-device-card"><small>BATTERY VOLTAGE</small><b>{deviceStatus.voltageMv == null ? "—" : (deviceStatus.voltageMv / 1000).toFixed(2) + " V"}</b><span>Reported by Android</span></div>
      </div> : <div className="phone-app-empty">Battery, device and app-private storage details appear here after you request a refresh.</div>}
      <small className="phone-files-note">Read-only diagnostics. WebPhone does not collect these values in the background or store them. Storage refers only to WebPhone's app-private files.</small>
    </section>
    <section className="phone-apps">
      <div className="phone-apps-heading">
        <div><label>INSTALLED APPS</label><p>{appsStatus}</p></div>
        <button type="button" onClick={refreshApps} disabled={!controlReady}>Refresh apps</button>
      </div>
      <input className="phone-app-search" aria-label="Search installed apps" placeholder="Search apps…" value={appSearch} onChange={event => setAppSearch(event.target.value)} />
      {apps.length ? <div className="phone-app-list">{apps.filter(app => (app.label + " " + app.packageName).toLowerCase().includes(appSearch.toLowerCase())).map(app =>
        <div className="phone-app-row" key={app.packageName}><span className="phone-app-mark">{app.label.slice(0,1).toUpperCase()}</span><span className="phone-app-name"><b>{app.label}</b><small>{app.packageName}</small></span><button type="button" disabled={!controlReady} onClick={() => launchApp(app)}>Open</button></div>)}</div>
        : <div className="phone-app-empty">Connect the phone and select Refresh apps to load launchable apps.</div>}
      <div className="phone-usage-heading"><div><label>APP USAGE · 24 HOURS</label><p>{usageStatus}</p></div><button type="button" onClick={refreshUsage} disabled={!controlReady}>Refresh usage</button></div>
      {usage.length ? <div className="phone-usage-list">{usage.map(item => <div className="phone-usage-row" key={item.packageName}><span>{item.label}</span><b>{formatDuration(item.foregroundMs)}</b></div>)}</div> : <div className="phone-app-empty">Usage details appear here after Usage Access is enabled on Android.</div>}
      <small className="phone-files-note">App listing and launch are limited to launcher-visible apps. Usage statistics require the separate Android Usage Access setting and are requested only when you press Refresh usage.</small>
    </section>
    <section className="phone-notifications">
      <div className="phone-notifications-heading"><div><label>PHONE NOTIFICATIONS</label><p>{notifications.length ? "Live notifications · newest first" : "Enable notification access in the Android companion app, then keep screen sharing active."}</p></div><button type="button" onClick={() => setNotifications([])} disabled={!notifications.length}>Clear</button></div>
      {notifications.length ? <div className="phone-notification-list">{notifications.map(item => <article className="phone-notification" key={item.id}><div><b>{item.title}</b><small>{item.app} · {new Date(item.postedAt).toLocaleTimeString()}</small></div><p>{item.text}</p></article>)}</div> : <div className="phone-notifications-empty">No notifications received in this session.</div>}
      <small className="phone-files-note">Notification access is optional and must be enabled in Android Settings. Notification text is relayed only during the active screen-sharing session and is not stored by WebPhone.</small>
    </section>
    <section className="phone-files">
      <div className="phone-files-heading">
        <div><label>PHONE STORAGE</label><p>{fileStatus}</p></div>
        <div className="phone-files-actions">
          {folderStack.length > 1 && <button type="button" onClick={goUpFolder} disabled={!controlReady}>Up one level</button>}
          <button type="button" onClick={refreshFiles} disabled={!controlReady}>Refresh folder</button>
        </div>
      </div>
      <div className="phone-folder-breadcrumbs" aria-label="Folder path">
        {folderStack.map((folder, index) => <span key={(folder.id ?? "root") + "-" + index}>
          {index > 0 && <b>/</b>}
          <button type="button" disabled={!controlReady || index === folderStack.length - 1} onClick={() => {
            const next = folderStack.slice(0, index + 1);
            setFolderStack(next);
            setFiles([]);
            setFileStatus("Opening " + folder.name + "…");
            sendGesture({ type: "files_list", requestId: crypto.randomUUID(), documentId: folder.id ?? "" });
          }}>{folder.name}</button>
        </span>)}
      </div>
      {files.length === 0 ? <div className="phone-files-empty">This folder is empty, or no shared folder is available yet.</div> :
        <div className="phone-files-list">{files.map((file) => <div className="phone-file-row" key={file.id}>
          <span className="phone-file-icon">{file.directory ? "▰" : "▤"}</span>
          <span className="phone-file-name">
            {file.directory ? <button type="button" className="phone-folder-open" disabled={!controlReady} onClick={() => openFolder(file)}>{file.name}</button> : <b>{file.name}</b>}
            <small>{file.directory ? "Folder · open" : file.mimeType}</small>
          </span>
          <span className="phone-file-size">{file.directory ? "—" : formatSize(file.size)}</span>
          {!file.directory && <button type="button" className="phone-file-download" disabled={!controlReady || file.size > 8 * 1024 * 1024} onClick={() => downloadFile(file)}>Download</button>}
        </div>)}</div>}
      <div className="phone-file-upload">
        <label htmlFor="webphone-upload">Upload from laptop</label>
        <input id="webphone-upload" type="file" onChange={uploadFile} disabled={!controlReady || transferBusy}/>
      </div>
      {transferStatus && <div className="phone-transfer-row"><p className="phone-transfer-status" role="status">{transferStatus}</p>{transferBusy && <button type="button" className="phone-transfer-cancel" onClick={cancelTransfer}>Cancel transfer</button>}</div>}
      <small className="phone-files-note">Uploads and downloads are limited to 8 MB per file and only use the folder you explicitly shared on Android.</small>
    </section>
    <div className="mirror-tip">1. Connect viewer here. 2. Start screen sharing on Android and approve the system prompt. 3. Enable WebPhone remote control in Android Accessibility settings. 4. Tap, swipe, or focus a non-password text field and send text.</div>
  </section>;
}


