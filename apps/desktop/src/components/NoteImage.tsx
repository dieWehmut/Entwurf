import { useEffect, useRef, useState } from "react";
import { Download, Expand, X } from "lucide-react";
import type { GeneratedImage } from "../lib/types";
import { errorMessage, type WorkspaceClient } from "../lib/workspace";
import "../styles/note-image.css";

export function NoteImage({ client, image }: { client: WorkspaceClient; image: GeneratedImage }) {
  const [asset, setAsset] = useState<{ id: string; url: string } | null>(null);
  const [error, setError] = useState("");
  const viewer = useRef<HTMLDialogElement>(null);
  const [retry, setRetry] = useState(0);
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
    <dialog ref={viewer} aria-label="笔记图片预览" onClick={event => { if (event.currentTarget === event.target) viewer.current?.close(); }}>
      <img src={asset.url} alt="笔记原图"/>
      <button type="button" aria-label="关闭预览" onClick={() => viewer.current?.close()}><X size={20}/></button>
    </dialog>
  </figure>;
}
