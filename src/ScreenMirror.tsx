import { useEffect, useRef, useState } from "react";
import { Monitor, Play, Square, Wifi } from "lucide-react";

type SavedDevice = { pairId: string; browserSecret: string; apiUrl: string; deviceName: string };
export default function ScreenMirror() {
  const video = useRef<HTMLVideoElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const peer = useRef<RTCPeerConnection | null>(null);
  const [status, setStatus] = useState("Ready to connect");
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const [listening, setListening] = useState(false);
  const pendingIce = useRef<RTCIceCandidateInit[]>([]);
  const remoteReady = useRef(false);

  const stop = () => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ type: "hangup" }));
    socket.current?.close();
    peer.current?.close();
    pendingIce.current = []; remoteReady.current = false;
    if (video.current) video.current.srcObject = null;
    socket.current = null; peer.current = null;
    setConnected(false); setListening(false); setStatus("Disconnected");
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
    ws.onclose = () => { setListening(false); setConnected(false); if (peer.current) setStatus("Signaling connection closed"); };
    ws.onmessage = async (event) => {
      try {
        const message = JSON.parse(String(event.data)) as { type: string; sdp?: string; candidate?: string; sdpMid?: string; sdpMLineIndex?: number };
        if (message.type === "offer" && message.sdp) {
          peer.current?.close();
          const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
          peer.current = pc;
          pc.ontrack = (trackEvent) => {
            if (video.current) {
              video.current.srcObject = trackEvent.streams[0];
              void video.current.play().catch(() => {});
            }
            setConnected(true); setStatus("Live screen connected");
          };
          pc.onicecandidate = (iceEvent) => {
            if (iceEvent.candidate && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "ice", candidate: iceEvent.candidate.candidate, sdpMid: iceEvent.candidate.sdpMid, sdpMLineIndex: iceEvent.candidate.sdpMLineIndex }));
            }
          };
          pc.onconnectionstatechange = () => {
            if (pc.connectionState === "failed" || pc.connectionState === "disconnected") setStatus("Media connection interrupted");
          };
          await pc.setRemoteDescription({ type: "offer", sdp: message.sdp });
          remoteReady.current = true;
          for (const candidate of pendingIce.current) await pc.addIceCandidate(candidate);
          pendingIce.current = [];
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          ws.send(JSON.stringify({ type: "answer", sdp: answer.sdp }));
          setStatus("Negotiating live video…");
        } else if (message.type === "ice" && message.candidate) {
          const candidate = { candidate: message.candidate, sdpMid: message.sdpMid, sdpMLineIndex: message.sdpMLineIndex };
          if (peer.current && remoteReady.current) await peer.current.addIceCandidate(candidate);
          else pendingIce.current.push(candidate);
        } else if (message.type === "hangup") {
          peer.current?.close(); peer.current = null;
          pendingIce.current = []; remoteReady.current = false;
          if (video.current) video.current.srcObject = null;
          setConnected(false); setStatus("Phone stopped screen sharing");
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not process WebRTC signaling.");
      }
    };
  };

  useEffect(() => () => { socket.current?.close(); peer.current?.close(); }, []);
  return <section className="mirror-panel">
    <div className="mirror-heading"><div><div className="eyebrow"><span className="eyebrow-line"/> WEBRTC LIVE VIEW</div><h2>Screen mirror</h2><p>Open this viewer first, then approve screen sharing on your Android phone.</p></div><span className={connected ? "mirror-live" : "mirror-idle"}><i/>{connected ? "LIVE" : "WAITING"}</span></div>
    <div className="mirror-video">
      <video ref={video} autoPlay playsInline muted/>
      {!connected && <div className="mirror-placeholder"><Monitor size={36}/><b>Your phone screen will appear here</b><span>WebRTC sends video peer-to-peer. The Worker relays signaling only.</span></div>}
    </div>
    <div className="mirror-controls">{!listening ? <button className="primary-btn" onClick={connect}><Play size={16}/> Connect viewer</button> : <button className="mirror-stop" onClick={stop}><Square size={15}/> Disconnect viewer</button>}<span><Wifi size={14}/>{status}</span></div>
    {error && <div className="mirror-error">{error}</div>}
    <div className="mirror-tip">1. Click Connect viewer here. 2. Open WebPhone on Android. 3. Tap START SCREEN SHARING and approve Android's prompt. Keep the app's sharing notification visible while streaming.</div>
  </section>;
}
