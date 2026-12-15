import { useLayoutEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ExternalLink, Smartphone } from "lucide-react";
import { Icons } from "./Icons";

export const pairingOrigin = "http://127.0.0.1:48124";
const browserUrl = pairingOrigin + "/pairing";
export const pairingUrl = browserUrl + "?embed=1";
const readyTimeoutMs = 3000;

type PairingState = "waiting" | "ready" | "stalled";

export function PhonePairing() {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PairingState>("waiting");
  const [openFailed, setOpenFailed] = useState(false);

  useLayoutEffect(() => {
    let settled = false;
    const onMessage = (event: MessageEvent) => {
      if (settled || event.origin !== pairingOrigin) return;
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null || (data as { type?: unknown }).type !== "orchester-pairing-ready") return;
      settled = true;
      window.clearTimeout(timer);
      setState("ready");
    };
    const timer = window.setTimeout(() => { if (!settled) setState("stalled"); }, readyTimeoutMs);
    window.addEventListener("message", onMessage);
    return () => {
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
  }, [attempt]);

  const reload = () => {
    setOpenFailed(false);
    setState("waiting");
    setAttempt(value => value + 1);
  };
  const openPairing = async () => {
    setOpenFailed(false);
    if (!isTauri()) {
      window.open(browserUrl, "_blank", "noopener,noreferrer");
      return;
    }
    try { await invoke("open_phone_pairing"); }
    catch { setOpenFailed(true); }
  };

  const status = state === "ready"
    ? { tone: "tone-ok", icon: Icons.ok, label: "服务已就绪" }
    : state === "stalled"
      ? { tone: "tone-warn", icon: Icons.alert, label: "页面未加载" }
      : { tone: "tone-muted", icon: Icons.dashed, label: "正在连接" };
  const StatusIcon = status.icon;

  return <section className="panel settings-group pairing-group" aria-label="Entwurf 手机配对">
    <div className="pairing-head">
      <h3><span className="pairing-title-icon" aria-hidden="true"><Smartphone size={15} strokeWidth={1.7} /></span>Entwurf 手机配对</h3>
      <span className={`status-pill ${status.tone}`} role="status"><StatusIcon size={12} aria-hidden="true" />{status.label}</span>
    </div>
    <div className="settings-card pairing-card">
      <p className="muted">让手机和这台电脑连上同一个局域网，然后用手机扫描配对页面上的二维码。</p>
      <div className="pairing-frame-wrap" aria-busy={state === "waiting"}>
        <iframe key={attempt} ref={frameRef} src={pairingUrl} title="Entwurf 手机配对"
          aria-hidden={state !== "ready"} tabIndex={state === "ready" ? 0 : -1} />
        {state !== "ready" && <div className={`pairing-overlay${state === "stalled" ? " is-stalled" : ""}`}>
          {state === "stalled" ? <div className="pairing-stalled" role="alert">
            <span className="pairing-stalled-icon" aria-hidden="true"><Icons.alert size={22} strokeWidth={1.7} /></span>
            <strong>暂时无法在这里显示配对码</strong>
            <p>可以在浏览器中打开配对页面。如果浏览器也无法连接，请在 Windows 电脑上运行 <code>Open.cmd</code>，然后重新加载。</p>
            <div className="pairing-actions">
              <button type="button" className="primary-button" onClick={openPairing}><ExternalLink size={14} aria-hidden="true" />在浏览器中打开</button>
              <button type="button" className="secondary-button" onClick={reload} aria-label="重新加载配对页面"><Icons.recheck size={14} aria-hidden="true" />重新加载</button>
            </div>
            {openFailed && <p>无法启动浏览器，请手动打开 <code>{browserUrl}</code></p>}
          </div> : <div className="pairing-waiting" role="status">
            <span className="pairing-beacon" aria-hidden="true"><span className="pairing-beacon-core"><Smartphone size={22} strokeWidth={1.6} /></span></span>
            <strong>正在连接本机配对服务</strong>
            <p>连接成功后会自动显示配对码。</p>
          </div>}
        </div>}
      </div>
      <p className="pairing-note">服务地址 <code>{pairingOrigin}</code> · 仅在本分区打开时加载</p>
    </div>
  </section>;
}
