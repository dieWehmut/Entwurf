import type { WorkspaceClient, WorkspaceSnapshot } from "./workspace";
import type { NoteTarget } from "./note-generation";
import type { StudySheet } from "./study-edition";

const maxOriginalBytes = 32 * 1024 * 1024;
export const manualImagePrefix = "web-manual-";

export function sameStudyTarget(snapshot: WorkspaceSnapshot | null, target: NoteTarget) {
  return snapshot?.project.id === target.project && snapshot.selected_task_id === target.task &&
    snapshot.current_version?.id === target.version;
}

export function identifyImage(header: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | undefined {
  const prefix = (...values: number[]) => values.every((n, i) => header[i] === n);
  if (prefix(137, 80, 78, 71, 13, 10, 26, 10)) return "image/png";
  if (prefix(255, 216, 255)) return "image/jpeg";
  if (prefix(82, 73, 70, 70) && String.fromCharCode(...header.slice(8, 12)) === "WEBP") return "image/webp";
}

export async function checkOriginal(file: File) {
  if (!file.size || file.size > maxOriginalBytes) throw new Error("请选择不超过 32 MiB 的非空原图。");
  const type = identifyImage(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  if (!type) throw new Error("请选择 ChatGPT 网页下载的 PNG、JPEG 或 WebP 原图。");
  const declared = file.type === "image/jpg" ? "image/jpeg" : file.type;
  if (declared && declared !== "application/octet-stream" && declared !== type) {
    throw new Error("文件类型与实际内容不符，请重新下载原图。");
  }
  return type;
}

export async function digest(data: ArrayBuffer | string) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const sum = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(sum), n => n.toString(16).padStart(2, "0")).join("");
}

// The user explicitly confirms their own download. This is a local import,
// never a run in the extension queue and never an ACK on that queue.
export async function retainWebOriginal(
  client: WorkspaceClient, target: NoteTarget, page: StudySheet, file: File, referenceHash?: string,
) {
  if (!page.id || !page.prompt.trim()) throw new Error("本页的出图要求已失效。");
  const mimeType = await checkOriginal(file);
  const raw = await file.arrayBuffer();
  if (raw.byteLength !== file.size) throw new Error("文件读取不完整，请重新选择。");
  const [sha, promptHash] = await Promise.all([digest(raw), digest(page.prompt)]);
  if (referenceHash === sha) throw new Error("选中了风格参考图，请改选本页在 ChatGPT 下载的原图。");
  // Bind a retry to the same page, even when the preceding save response
  // was lost. A different file cannot silently replace that page.
  const run = manualImagePrefix + await digest(JSON.stringify([target.project, target.task, target.version, page.id, promptHash]));
  let snapshot = await client.call("workspace_snapshot", { taskId: target.task });
  if (!sameStudyTarget(snapshot, target)) throw new Error("当前任务或资料版本已变更，请返回原任务。");
  const images = snapshot.project.generated_images ?? [];
  if (images.some(item => item.sha256 === sha && item.run_id !== run)) {
    throw new Error("这张图已用于其他页面或任务，请选择本页的另一张原图。");
  }
  const saved = images.find(item => item.run_id === run);
  if (saved && saved.sha256 !== sha) throw new Error("已保存过本页，请选择上次使用的原文件来恢复进度。");
  if (!saved) {
    snapshot = await client.call("import_generated_image", {
      taskId: target.task, baseVersionId: target.version, runId: run,
      promptSha256: promptHash, expectedSha256: sha, mimeType, bytes: new Uint8Array(raw),
    });
  }
  const item = snapshot.project.generated_images?.find(image => image.run_id === run);
  if (!sameStudyTarget(snapshot, target) || !item || item.sha256 !== sha || item.prompt_sha256 !== promptHash ||
      item.task_id !== target.task || item.base_version_id !== target.version ||
      item.mime_type !== mimeType || item.byte_len !== raw.byteLength) {
    throw new Error("保存的记录与本页不一致，未推进页码。");
  }
  const bytes = new Uint8Array(await client.call("generated_image_bytes", { taskId: target.task, imageId: item.id }));
  if (bytes.byteLength !== item.byte_len || await digest(bytes.buffer) !== sha) {
    throw new Error("已保存原图校验失败，请检查原文件后重试。");
  }
  return { snapshot, run };
}
