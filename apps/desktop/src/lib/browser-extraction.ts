import type { PDFPageProxy } from "pdfjs-dist";
interface ExtractionPage {
  page: number | null; text: string; engine: "pdfjs" | "tesseract.js"; is_ocr: boolean;
  region: { left: number; top: number; width: number; height: number; unit: "pdf_millipoints" | "pixels" };
}
export interface Extraction {
  schema_version: 1; source_sha256: string; source_kind: "pdf" | "image"; page_count: number;
  pages: ExtractionPage[]; diagnostics: { level: "info" | "warning" | "error"; code: string; message: string }[];
}
const asset = (path: string) => new URL(`${import.meta.env.BASE_URL}vendor/${path}`, location.origin).href;
const TEXT_VIEW_EPSILON = 0.01;
const finiteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * Decides whether a PDF.js text item's estimated glyph box belongs to the
 * visible page area. `view` is `page.view` ([x0, y0, x1, y1] in unrotated user
 * space, the normalised CropBox ∩ MediaBox), and PDF.js reports text
 * transforms in that same unrotated space, so page rotation never needs to be
 * applied again. Marked-content items, malformed views and unusable transforms
 * are rejected; invalid dimensions or zero transform axes fall back to the
 * baseline origin. Rejecting every item makes the caller render the visible
 * page for OCR instead of importing clipped or hidden text.
 */
export function isTextItemVisible(item: unknown, view: unknown): boolean {
  if (!item || typeof item !== "object" || !("str" in item) || typeof item.str !== "string") return false;
  if (!Array.isArray(view) || view.length < 4) return false;
  const [x0, y0, x1, y1] = view as unknown[];
  if (!finiteNumber(x0) || !finiteNumber(y0) || !finiteNumber(x1) || !finiteNumber(y1) || x1 <= x0 || y1 <= y0) return false;
  const inside = (x: number, y: number) => x >= x0 - TEXT_VIEW_EPSILON && x <= x1 + TEXT_VIEW_EPSILON && y >= y0 - TEXT_VIEW_EPSILON && y <= y1 + TEXT_VIEW_EPSILON;
  const { transform, width, height, dir } = item as { transform?: unknown; width?: unknown; height?: unknown; dir?: unknown };
  if (!Array.isArray(transform) || transform.length < 6) return false;
  const [a, b, c, d, e, f] = transform as unknown[];
  if (!finiteNumber(e) || !finiteNumber(f)) return false;
  const baselineVisible = inside(e, f);
  if (!finiteNumber(a) || !finiteNumber(b) || !finiteNumber(c) || !finiteNumber(d)) return baselineVisible;
  if (!finiteNumber(width) || !finiteNumber(height) || width < 0 || height < 0) return baselineVisible;
  const uLength = Math.hypot(a, b);
  const vLength = Math.hypot(c, d);
  if (!(uLength > 0) || !(vLength > 0) || !Number.isFinite(uLength) || !Number.isFinite(vLength)) return baselineVisible;
  const ux = a / uLength, uy = b / uLength;
  const vx = c / vLength, vy = d / vLength;
  // Horizontal text advances along u with glyph height along v; vertical
  // (ttb) text advances downward along -v with glyph width along u.
  const [cx, cy] = dir === "ttb"
    ? [e - vx * height / 2 + ux * width * 0.25, f - vy * height / 2 + uy * width * 0.25]
    : [e + ux * width / 2 + vx * height * 0.25, f + uy * width / 2 + vy * height * 0.25];
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return baselineVisible;
  return inside(cx, cy);
}
function encodedJpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset++] !== 0xff) break;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker) && length >= 7) return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
    offset += length;
  }
  throw new Error("无法读取 JPEG 原始尺寸，请检查图片文件。");
}
async function recognize(canvas: HTMLCanvasElement, languages: string) {
  const { createWorker } = await import("tesseract.js");
  const worker = await createWorker(languages.split("+").filter(Boolean), 1, {
    workerPath: asset("tesseract/worker.min.js"), corePath: asset("tesseract/core"), langPath: asset("tesseract/lang"),
    workerBlobURL: false,
  });
  try { return (await worker.recognize(canvas)).data.text; }
  finally { await worker.terminate(); }
}
export async function extractBinary(file: File, languages = "chi_sim+eng"): Promise<Extraction | null> {
  const isPdf = /\.pdf$/i.test(file.name);
  if (!isPdf && !/\.(png|jpe?g|webp|bmp|tiff?)$/i.test(file.name)) return null;
  if (!languages.split("+").every(language => language === "eng" || language === "chi_sim")) throw new Error("浏览器已内置 eng 与 chi_sim OCR 语言，请在设置中选择这两种语言。");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const extraction: Extraction = { schema_version: 1, source_sha256: Array.from(digest, value => value.toString(16).padStart(2, "0")).join(""), source_kind: isPdf ? "pdf" : "image", page_count: 1, pages: [], diagnostics: [] };
  if (!isPdf) {
    const canvas = document.createElement("canvas");
    if (/\.tiff?$/i.test(file.name)) {
      const tiff = await import("utif");
      const frames = tiff.decode(bytes.buffer);
      if (!frames[0]) throw new Error("TIFF 文件没有可解码图像。");
      if (frames.length > 1) extraction.diagnostics.push({ level: "warning", code: "multipage_tiff", message: "此 TIFF 含多个图像，本次仅提取第一幅；请将其余图像分别导入并核对。" });
      tiff.decodeImage(bytes.buffer, frames[0]);
      canvas.width = frames[0].width; canvas.height = frames[0].height;
      canvas.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(tiff.toRGBA8(frames[0])), canvas.width, canvas.height), 0, 0);
    } else {
      const bitmap = await createImageBitmap(file);
      try { canvas.width = bitmap.width; canvas.height = bitmap.height; canvas.getContext("2d")!.drawImage(bitmap, 0, 0); }
      finally { bitmap.close(); }
    }
    const text = await recognize(canvas, languages);
    // OCR uses the visually oriented bitmap, but whole-image anchors describe
    // the retained encoded source. EXIF rotations can swap displayed axes.
    const sourceSize = encodedJpegSize(bytes) ?? { width: canvas.width, height: canvas.height };
    extraction.pages.push({ page: null, text, engine: "tesseract.js", is_ocr: true, region: { left: 0, top: 0, ...sourceSize, unit: "pixels" } });
    if (!text.trim()) extraction.diagnostics.push({ level: "info", code: "empty_image", message: "图像未识别出文字，请核对原件。" });
    return extraction;
  }
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = asset("pdfjs/pdf.worker.min.mjs");
  const pdf = await pdfjs.getDocument({ data: bytes, cMapUrl: asset("pdfjs/cmaps/"), cMapPacked: true, standardFontDataUrl: asset("pdfjs/standard_fonts/"), wasmUrl: asset("pdfjs/wasm/") }).promise.catch((error: unknown) => {
    extraction.page_count = 0;
    extraction.diagnostics.push({ level: "error", code: "pdf_open_failed", message: `无法打开 PDF：${String(error)}` });
    return null;
  });
  if (!pdf) return extraction;
  extraction.page_count = pdf.numPages;
  try {
    // Keep the engine's initial reported range stable throughout extraction.
    for (let number = 1; number <= extraction.page_count; number++) {
      let page: PDFPageProxy | undefined;
      let region = { left: 0, top: 0, width: 1, height: 1, unit: "pdf_millipoints" as const };
      try {
        page = await pdf.getPage(number);
        const viewport = page.getViewport({ scale: 1 });
        region = { ...region, width: Math.round(viewport.width * 1000), height: Math.round(viewport.height * 1000) };
        const content = await page.getTextContent();
        const pageView = page.view;
        // PDF.js only drops glyphs whose baseline start lies outside page.view;
        // keep items whose estimated glyph box is actually inside the visible area.
        let text = content.items.filter(item => isTextItemVisible(item, pageView)).map(item => "str" in item ? `${item.str}${item.hasEOL ? "\n" : " "}` : "").join("").trim();
        let isOcr = false;
        if (!text) {
          const canvas = document.createElement("canvas"); const renderViewport = page.getViewport({ scale: 2 });
          canvas.width = Math.ceil(renderViewport.width); canvas.height = Math.ceil(renderViewport.height);
          await page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport: renderViewport }).promise;
          text = await recognize(canvas, languages); isOcr = true;
        }
        extraction.pages.push({ page: number, text, engine: isOcr ? "tesseract.js" : "pdfjs", is_ocr: isOcr, region });
        if (!text.trim()) extraction.diagnostics.push({ level: "info", code: "pdf_page_text_empty", message: `第 ${number} 页未提取到文字，需要人工核对。` });
      } catch (error) {
        extraction.pages.push({ page: number, text: "", engine: "pdfjs", is_ocr: false, region });
        extraction.diagnostics.push({ level: "error", code: "page_extraction_failed", message: `第 ${number} 页解析失败：${String(error)}` });
      } finally { page?.cleanup(); }
    }
  } finally { await pdf.destroy(); }
  return extraction;
}
