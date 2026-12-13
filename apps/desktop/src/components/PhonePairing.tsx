import { useEffect, useRef, useState } from "react";
import { Smartphone } from "lucide-react";
import { Icons } from "./Icons";

export const pairingUrl = "http://127.0.0.1:48124/pairing?embed=1";
export const pairingOrigin = "http://127.0.0.1:48124";
const readyTimeoutMs = 3000;

type PairingState = "waiting" | "ready" | "stalled";

export function PhonePairing() {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PairingState>("waiting");

  useEffect(() => {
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
    setState("waiting");
    setAttempt(value => value + 1);
  };

  const status = state === "ready"
    ? { tone: "tone-ok", icon: Icons.ok, label: "服务已就绪" }
    : state === "stalled"
      ? { tone: "tone-warn", icon: Icons.alert, label: "服务未响应" }
      : { tone: "tone-muted", icon: Icons.dashed, label: "等待就绪信号" };
  const StatusIcon = status.icon;

  return <section className="panel settings-group pairing-group" aria-label="Entwurf 手机配对">
    <div className="pairing-head">
      <h3><span className="pairing-title-icon" aria-hidden="true"><Smartphone size={15} strokeWidth={1.7} /></span>Entwurf 手机配对</h3>
      <span className={`status-pill ${status.tone}`} role="status"><StatusIcon size={12} aria-hidden="true" />{status.label}</span>
    </div>
    <div className="settings-card pairing-card">
      <p className="muted">把手机连接到这台电脑。配对页面由本机配对服务提供，打开本分区时才会加载。</p>
      <div className="pairing-frame-wrap" aria-busy={state !== "ready"}>
        <iframe key={attempt} ref={frameRef} src={pairingUrl} title="Entwurf 手机配对" />
        {state !== "ready" && <div className={`pairing-overlay${state === "stalled" ? " is-stalled" : ""}`}>
          {state === "stalled" ? <div className="pairing-stalled" role="alert">
            <span className="pairing-stalled-icon" aria-hidden="true"><Icons.alert size={22} strokeWidth={1.7} /></span>
            <strong>配对服务未响应</strong>
            <p>请先在 Windows 电脑端运行 <code>Open.cmd</code> 启动本机服务，再重新加载配对页面。</p>
            <button className="secondary-button" onClick={reload} aria-label="重新加载配对页面"><Icons.recheck size={14} aria-hidden="true" />重新加载</button>
          </div> : <div className="pairing-waiting" role="status">
            <span className="pairing-beacon" aria-hidden="true"><span className="pairing-beacon-core"><Smartphone size={22} strokeWidth={1.6} /></span></span>
            <strong>正在连接本机配对服务</strong>
            <p>等待配对页面发出就绪信号。</p>
          </div>}
          <p className="pairing-endpoint" aria-hidden="true">{pairingOrigin}</p>
        </div>}
      </div>
      <p className="pairing-note">服务地址 <code>{pairingOrigin}</code> · 仅在本分区打开时加载</p>
    </div>
  </section>;
}
