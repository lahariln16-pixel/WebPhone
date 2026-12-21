import { useState } from "react";
import PairingDialog from "./PairingDialog";
import ScreenMirror from "./ScreenMirror";
import {
  AppWindow, Battery, Bell, Camera, Check, ChevronRight, CircleHelp, Command,
  File, Files, Folder, Home, LayoutDashboard, Link2, LockKeyhole, Menu,
  MessageSquare, Monitor, MoreHorizontal, Plus, Radio, RefreshCw, Settings,
  ShieldCheck,
  Smartphone, Wifi, X, Zap,
} from "lucide-react";

type Section = "Overview" | "Screen mirror" | "Files" | "Messages" | "Notifications" | "Apps" | "Camera" | "Settings";
const nav: { label: Section; icon: typeof Home }[] = [
  { label: "Overview", icon: LayoutDashboard },
  { label: "Screen mirror", icon: Monitor },
  { label: "Files", icon: Files },
  { label: "Messages", icon: MessageSquare },
  { label: "Notifications", icon: Bell },
  { label: "Apps", icon: AppWindow },
  { label: "Camera", icon: Camera },
];
const activities = [
  { icon: File, title: "Device storage", detail: "File access will appear after pairing", time: "Ready" },
  { icon: Bell, title: "Notifications", detail: "No phone notifications synced yet", time: "Waiting" },
  { icon: ShieldCheck, title: "Connection security", detail: "Pairing is protected by a one-time code", time: "Secure" },
];
function App() {
  const [section, setSection] = useState<Section>("Overview");
  const [menuOpen, setMenuOpen] = useState(false);
  const [toast, setToast] = useState("");
  const [pairingOpen, setPairingOpen] = useState(false);
  const [deviceName, setDeviceName] = useState(() => {
    try { return (JSON.parse(localStorage.getItem("webphone-paired-device") ?? "null") as { deviceName?: string } | null)?.deviceName ?? ""; } catch { return ""; }
  });
  const notify = (message: string) => { setToast(message); window.setTimeout(() => setToast(""), 2600); };
  const activeNav = nav.find((item) => item.label === section);
  const pageTitle = section === "Overview" ? "Device overview" : section;
  return <div className="app-shell">
    <aside className={`sidebar ${menuOpen ? "sidebar-open" : ""}`}>
      <div className="brand"><div className="brand-mark"><Smartphone size={20}/></div><div><strong>webphone</strong><span>DEVICE STUDIO</span></div><button className="icon-btn mobile-close" onClick={() => setMenuOpen(false)} aria-label="Close menu"><X size={18}/></button></div>
      <div className="workspace-label">WORKSPACE</div>
      <button className={`workspace ${section === "Overview" ? "selected" : ""}`} onClick={() => setSection("Overview")}><div className="workspace-icon"><Home size={17}/></div><span>My workspace</span><ChevronRight size={15}/></button>
      <div className="nav-label">MANAGE DEVICE</div>
      <nav>{nav.map(({label,icon:Icon}) => <button key={label} className={`nav-item ${section === label ? "active" : ""}`} onClick={() => {setSection(label);setMenuOpen(false);}}><Icon size={18}/><span>{label}</span>{label === "Notifications" && <i className="nav-dot"/>}</button>)}</nav>
      <div className="sidebar-spacer"/>
      <div className="connection-mini"><div className="connection-mini-icon"><Radio size={17}/></div><div><strong>{deviceName || "No device connected"}</strong><span>{deviceName ? "Paired with this workspace" : "Pair a phone to get started"}</span></div><span className="status-dot"/></div>
      <button className={`nav-item ${section === "Settings" ? "active" : ""}`} onClick={() => setSection("Settings")}><Settings size={18}/><span>Settings</span></button>
      <div className="profile"><div className="avatar">W</div><div><strong>WebPhone workspace</strong><span>Personal plan</span></div><MoreHorizontal size={18}/></div>
    </aside>
    {menuOpen && <button className="scrim" onClick={() => setMenuOpen(false)} aria-label="Close navigation"/>}
    <main className="main">
      <header className="topbar"><div className="top-left"><button className="icon-btn mobile-menu" onClick={() => setMenuOpen(true)} aria-label="Open menu"><Menu size={20}/></button><div className="breadcrumb">Workspace <span>/</span> <b>{pageTitle}</b></div></div><div className="top-actions"><div className="secure-pill"><LockKeyhole size={13}/> PRIVATE WORKSPACE</div><button className="icon-btn" aria-label="Help" onClick={() => notify("Help centre is coming soon.")}><CircleHelp size={18}/></button><div className="top-avatar">W</div></div></header>
      <div className="content">
        <div className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line"/> YOUR PERSONAL DEVICE HUB</div><h1>{pageTitle}<span className="heading-period">.</span></h1><p>Everything on your phone, in one calm and secure place.</p></div><button className="primary-btn" onClick={() => setPairingOpen(true)}><Plus size={17}/> Connect a device</button></div>
        {section === "Overview" ? <>
          <section className="hero-card"><div className="hero-glow"/><div className="hero-copy"><div className="live-label"><span/> READY WHEN YOU ARE</div><h2>Your phone.<br/><em>Your browser.</em><br/>Your control.</h2><p>Connect your Android phone to unlock a seamless workspace for your screen, files, messages and more.</p><button className="hero-btn" onClick={() => setPairingOpen(true)}><Link2 size={16}/> Pair your Android phone <ChevronRight size={16}/></button><div className="hero-foot"><ShieldCheck size={14}/> Your connection. Your permission. Your control.</div></div><div className="phone-stage"><div className="orbit orbit-one"/><div className="orbit orbit-two"/><div className="phone-frame"><div className="phone-island"/><div className="phone-screen"><div className="phone-status"><span>9:41</span><span><Wifi size={11}/><Battery size={13}/></span></div><div className="phone-date">MONDAY, DECEMBER 21</div><div className="phone-clock">09:41</div><div className="phone-weather">A little more connected.</div><div className="phone-widget"><div className="widget-icon"><Zap size={15}/></div><div><b>WebPhone</b><span>Ready to connect</span></div><ChevronRight size={14}/></div><div className="app-icons"><span>◉</span><span>▣</span><span>✉</span><span>◈</span></div><div className="phone-dock"><i/><i/><i/><i/></div></div></div><div className="float-chip chip-top"><span className="chip-pulse"/><span>Awaiting connection</span></div><div className="float-chip chip-bottom"><ShieldCheck size={15}/><span>Secure by design</span></div></div></section>
          <div className="section-row"><div><h3>Device status</h3><p>Your connected device at a glance</p></div><span className="muted-tag"><span/> {deviceName ? "PAIRED" : "NOT PAIRED"}</span></div>
          <div className="stats-grid"><div className="stat-card"><div className="stat-top"><span>DEVICE</span><Smartphone size={17}/></div><div className="stat-value">{deviceName || "No device"} <span className="stat-sub">{deviceName ? "paired" : "connected"}</span></div><div className="stat-bottom"><span className="tiny-dot"/> {deviceName ? "Trusted device remembered" : "Waiting for your phone"}</div></div><div className="stat-card"><div className="stat-top"><span>BATTERY</span><Battery size={17}/></div><div className="stat-value">— <span className="stat-sub">%</span></div><div className="stat-bottom">Available after pairing</div></div><div className="stat-card"><div className="stat-top"><span>NETWORK</span><Wifi size={17}/></div><div className="stat-value">—</div><div className="stat-bottom">Connection not established</div></div><div className="stat-card"><div className="stat-top"><span>LAST SYNC</span><RefreshCw size={17}/></div><div className="stat-value">Never</div><div className="stat-bottom">Your activity will show here</div></div></div>
          <div className="lower-grid"><section className="panel activity-panel"><div className="panel-heading"><div><h3>Recent activity</h3><p>Updates from your connected phone</p></div><button className="text-btn" onClick={() => notify("No activity to refresh yet.")}>View all <ChevronRight size={15}/></button></div>{activities.map(({icon:Icon,title,detail,time})=><div className="activity-row" key={title}><div className="activity-icon"><Icon size={17}/></div><div className="activity-text"><b>{title}</b><span>{detail}</span></div><span className="activity-time">{time}</span></div>)}</section><section className="panel quick-panel"><div className="panel-heading"><div><h3>Quick access</h3><p>Jump into your tools</p></div><Command size={17}/></div><div className="quick-grid">{[{icon:Monitor,label:"Screen mirror"},{icon:Folder,label:"File manager"},{icon:MessageSquare,label:"Messages"},{icon:Bell,label:"Notifications"}].map(({icon:Icon,label})=><button className="quick-action" key={label} onClick={()=>setSection(label === "File manager" ? "Files" : label as Section)}><Icon size={18}/><span>{label}</span><ChevronRight size={14}/></button>)}</div></section></div>
        </> : section === "Screen mirror" || section === "Files" ? <ScreenMirror/> : <section className="empty-section"><div className="empty-icon">{activeNav ? <activeNav.icon size={26}/> : <Settings size={26}/>}</div><div className="eyebrow">COMING IN A FUTURE MILESTONE</div><h2>{section} is getting ready.</h2><p>Connect your Android phone to use this feature. We're building the secure pairing foundation first.</p><button className="primary-btn" onClick={() => setPairingOpen(true)}><Plus size={16}/> Connect a device</button></section>}
        <footer className="footer"><span>WEBPHONE <b>0.1.0</b></span><span><span className="footer-dot"/> All systems ready <i/> Built for your privacy</span></footer>
      </div>
    </main>
    {toast && <div className="toast"><Check size={16}/>{toast}</div>}
    {pairingOpen && <PairingDialog onClose={() => setPairingOpen(false)} onPaired={(name) => { setDeviceName(name); if (name) notify(`${name} paired successfully.`); }}/>}
  </div>;
}
export default App;
