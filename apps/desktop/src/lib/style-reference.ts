import { identifyImage, digest } from "./web-original";

export type StyleReference = {
  sha256: string;
  mime_type: "image/png" | "image/jpeg" | "image/webp";
  base64: string;
};

export const STYLE_REFERENCE_LIMIT = 4 * 1024 * 1024;

const MAX_PIXELS = 25_000_000;
const BASE64_CHUNK_SIZE = 0x2000;

type MimeType = StyleReference["mime_type"];

function isSupportedMime(value: string): value is MimeType {
  return value === "image/png" || value === "image/jpeg" || value === "image/webp";
}

async function verifyImageDecodes(bytes: Uint8Array<ArrayBuffer>, mimeType: MimeType): Promise<void> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
  } catch {
    throw new Error("参考图片无法解码，请确认文件未损坏后重试。");
  }
  try {
    if (!bitmap.width || !bitmap.height) {
      throw new Error("参考图片无法解码，请确认文件未损坏后重试。");
    }
    if (bitmap.width * bitmap.height > MAX_PIXELS) {
      throw new Error("参考图片尺寸过大（超过 2500 万像素），请缩小后重试。");
    }
  } finally {
    bitmap.close?.();
  }
}

function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_SIZE)));
  }
  return btoa(parts.join(""));
}

export async function readStyleReference(file: File): Promise<StyleReference> {
  const declared = (file.type.split(";")[0] ?? "").trim().toLowerCase();
  if (declared && !isSupportedMime(declared)) {
    throw new Error("仅支持 PNG、JPEG 或 WebP 格式的参考图片。");
  }
  if (file.size > STYLE_REFERENCE_LIMIT) {
    throw new Error("参考图片不能超过 4 MiB，请压缩后重试。");
  }

  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new Error("无法读取参考图片，请重新选择。");
  }
  if (bytes.byteLength === 0) {
    throw new Error("参考图片不能为空，请重新选择。");
  }
  if (bytes.byteLength > STYLE_REFERENCE_LIMIT) {
    throw new Error("参考图片不能超过 4 MiB，请压缩后重试。");
  }

  const detected = identifyImage(bytes);
  if (!detected) {
    throw new Error("仅支持 PNG、JPEG 或 WebP 格式的参考图片。");
  }
  if (declared && declared !== detected) {
    throw new Error("参考图片的实际格式与文件类型不符，请重新选择。");
  }

  await verifyImageDecodes(bytes, detected);

  return {
    sha256: await digest(bytes.buffer),
    mime_type: detected,
    base64: toBase64(bytes),
  };
}
