import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Download, Expand, Maximize2, X, ZoomIn, ZoomOut } from "lucide-react";
import type { GeneratedImage } from "../lib/types";
import { errorMessage, type WorkspaceClient } from "../lib/workspace";
import "../styles/note-image.css";

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.25;

export function NoteImage({ client, image }: { client: WorkspaceClient; image: GeneratedImage }) {
  const [asset, setAsset] = useState<{ id: string; url: string } | null>(null);
  const [error, setError] = useState("");
  const viewer = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [retry, setRetry] = useState(0);
  const center = useRef({ x: 0.5, y: 0.5 });
  const changeZoom = (amount: number) => {
    const area = viewport.current;
    if (!area) return;
    center.current = {
      x: (area.scrollLeft + area.clientWidth / 2) / area.scrollWidth,
      y: (area.scrollTop + area.clientHeight / 2) / area.scrollHeight,
    };
    setZoom(current => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, current + amount)));
  };
  const resetView = () => setZoom(1);
  const handleViewerKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key === "+" || key === "=") {
      event.preventDefault();
      changeZoom(ZOOM_STEP);
    } else if (key === "-" || key === "_") {
      event.preventDefault();
      changeZoom(-ZOOM_STEP);
    } else if (key === "0" || key === "f") {
      event.preventDefault();
      resetView();
    }
  };
  useEffect(() => {
    let src = "";
    let live = true;
    setError("");
    void client.call("generated_image_bytes", { taskId: image.task_id, imageId: image.id }).then(data => {
      if (!live) return;
      if (!data.length || data.length !== image.byte_len) throw new Error("原图大小不匹配，请重新读取。");
      src = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: image.mime_type }));
      setAsset({ id: image.id, url: src });
    }).catch(reason => { if (live) setError(errorMessage(reason)); });
    return () => { live = false; if (src) URL.revokeObjectURL(src); };
  }, [client, image.id, image.task_id, image.mime_type, image.byte_len, retry]);
  useLayoutEffect(() => {
    const area = viewport.current;
    if (!area || !viewer.current?.open) return;
    area.scrollLeft = area.scrollWidth * center.current.x - area.clientWidth / 2;
    area.scrollTop = area.scrollHeight * center.current.y - area.clientHeight / 2;
  }, [zoom]);
  if (error) return <div role="alert">{error} <button onClick={() => { setAsset(null); setRetry(i => i + 1); }}>重新读取原图</button></div>;
  if (!asset || asset.id !== image.id) return <div role="status">正在读取原图…</div>;
  const name = "Entwurf-" + image.id + "." + image.mime_type.split("/")[1];
  return <figure className="note-image">
    <button type="button" className="note-image-open" aria-label="放大图片" onClick={() => viewer.current?.showModal()}>
      <img src={asset.url} alt="生成的笔记图片" onError={() => setError("无法显示已保存的图片。")} />
      <span><Expand size={18}/></span>
    </button>
    <figcaption><span>{image.width} × {image.height}</span>
      <a href={asset.url} download={name}><Download size={16}/>保存原图</a>
    </figcaption>
    <dialog ref={viewer} aria-label="笔记图片预览" onClick={event => { if (event.currentTarget === event.target) viewer.current?.close(); }} onKeyDown={handleViewerKeyDown} onClose={resetView}>
      <div className="note-image-viewer">
        <div ref={viewport} className="note-image-viewport" role="group" aria-label="图片预览区域" tabIndex={0}>
          <img src={asset.url} alt="笔记原图" width={image.width} height={image.height}
            style={{ width: `min(${zoom * 100}cqw, ${zoom * 100 * image.width / image.height}cqh)` }}/>
        </div>
        <div className="note-image-toolbar" role="group" aria-label="图片缩放控制">
          <button type="button" aria-label="缩小" aria-keyshortcuts="-" aria-disabled={zoom <= ZOOM_MIN} title="缩小（-）" onClick={() => changeZoom(-ZOOM_STEP)}><ZoomOut size={18}/></button>
          <output className="note-image-zoom" aria-live="polite" aria-atomic="true" aria-label="当前缩放比例">{Math.round(zoom * 100)}%</output>
          <button type="button" aria-label="放大" aria-keyshortcuts="Shift+=" aria-disabled={zoom >= ZOOM_MAX} title="放大（+）" onClick={() => changeZoom(ZOOM_STEP)}><ZoomIn size={18}/></button>
          <button type="button" aria-label="适应画面" aria-keyshortcuts="0 F" title="适应画面（0 或 F）" onClick={resetView}><Maximize2 size={18}/></button>
          <a href={asset.url} download={name} aria-label="下载原图" title="下载原图"><Download size={18}/></a>
        </div>
      </div>
      <button type="button" aria-label="关闭预览" onClick={() => viewer.current?.close()}><X size={20}/></button>
    </dialog>
  </figure>;
}
