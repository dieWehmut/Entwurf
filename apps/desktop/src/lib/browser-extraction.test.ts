import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { degrees, PDFDocument, StandardFonts } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { isTextItemVisible } from "./browser-extraction";

// Vite rewrites import.meta.url under the jsdom environment, so locate the
// repository fixtures by walking up from the package working directory.
function fixture(name: string) {
  for (let directory = process.cwd(); ; directory = dirname(directory)) {
    const path = resolve(directory, "fixtures/public/ingestion", name);
    if (existsSync(path)) return new Uint8Array(readFileSync(path));
    if (dirname(directory) === directory) throw new Error(`fixture not found: ${name}`);
  }
}
const loadPdf = (bytes: Uint8Array) => getDocument({ data: bytes.slice(), verbosity: 0 }).promise;

const baseItem = { str: "Text", dir: "ltr", width: 50, height: 12, transform: [12, 0, 0, 12, 100, 700], fontName: "F1", hasEOL: false };
const make = (overrides: Record<string, unknown> = {}) => ({ ...baseItem, ...overrides });
// Mirrors how extractBinary joins visible items, without touching browser APIs.
const visibleText = (items: readonly unknown[], view: readonly number[]) => items
  .filter(entry => isTextItemVisible(entry, view))
  .map(entry => {
    const { str, hasEOL } = entry as { str: string; hasEOL?: boolean };
    return `${str}${hasEOL ? "\n" : " "}`;
  })
  .join("")
  .trim();
type GeometryItem = { str?: unknown; dir: string; width: number; height: number; transform: number[]; hasEOL?: boolean };
// Estimated glyph-box centroid, used to cross-check against rotated viewports.
function estimatedCentroid(item: GeometryItem) {
  const [a, b, c, d, e, f] = item.transform;
  const uLength = Math.hypot(a, b), vLength = Math.hypot(c, d);
  const ux = a / uLength, uy = b / uLength, vx = c / vLength, vy = d / vLength;
  return item.dir === "ttb"
    ? [e - vx * item.height / 2 + ux * item.width * 0.25, f - vy * item.height / 2 + uy * item.width * 0.25]
    : [e + ux * item.width / 2 + vx * item.height * 0.25, f + uy * item.width / 2 + vy * item.height * 0.25];
}

describe("isTextItemVisible", () => {
  it("ignores marked-content and non-text entries", () => {
    const view = [0, 0, 612, 792];
    expect(isTextItemVisible(make(), view)).toBe(true);
    for (const entry of [
      null, undefined, "text", 7, [], {}, { type: "beginMarkedContent" }, { type: "beginMarkedContentProps", id: "P1" }, { type: "endMarkedContent" },
      make({ str: 42 }), make({ str: undefined }), make({ str: null }),
    ]) expect(isTextItemVisible(entry, view)).toBe(false);
  });

  it("rejects malformed views so the page falls back to visible-area OCR", () => {
    for (const invalid of [
      null, undefined, "0 0 612 792", { length: 4, 0: 0, 1: 0, 2: 612, 3: 792 }, [], [0, 0, 612],
      [0, 0, NaN, 792], [0, 0, 612, Infinity], [0, 0, "612", 792], [0, 0, 612, null],
      [0, 0, 0, 792], [0, 0, 612, 0], [612, 0, 0, 792], [0, 792, 612, 0], [100, 100, 100, 200], [100, 100, 200, 100],
    ]) expect(isTextItemVisible(make(), invalid)).toBe(false);
    expect(isTextItemVisible(make(), [0, 0, 612, 792, 999])).toBe(true);
  });

  it("keeps glyph boxes centred in the view and rejects boxes whose body lies outside", () => {
    const view = [-50, -20, 250, 180];
    expect(isTextItemVisible(make({ transform: [12, 0, 0, 12, 0, 50] }), view)).toBe(true);
    // Origin left of the crop, but the estimated glyph box is centred inside it.
    expect(isTextItemVisible(make({ transform: [12, 0, 0, 12, -60, 50], width: 30 }), view)).toBe(true);
    // Baseline origin is inside the view, yet most of the advance crosses the right edge.
    expect(isTextItemVisible(make({ transform: [12, 0, 0, 12, 200, 50], width: 200 }), view)).toBe(false);
    // Baseline origin sits on the top edge while the glyph height extends above it.
    expect(isTextItemVisible(make({ transform: [12, 0, 0, 12, 0, 170], width: 50, height: 60 }), view)).toBe(false);
    expect(isTextItemVisible(make({ transform: [12, 0, 0, 12, 400, 50] }), view)).toBe(false);
    expect(isTextItemVisible(make({ transform: [12, 0, 0, 12, 0, -80] }), view)).toBe(false);
  });

  it("allows a tiny epsilon at the view boundary", () => {
    const unit = [0, 0, 100, 100];
    const dot = (x: number, y: number) => make({ transform: [10, 0, 0, 10, x, y], width: 0, height: 0 });
    expect(isTextItemVisible(dot(0, 0), unit)).toBe(true);
    expect(isTextItemVisible(dot(100.005, 50), unit)).toBe(true);
    expect(isTextItemVisible(dot(100.02, 50), unit)).toBe(false);
    expect(isTextItemVisible(dot(-0.005, 50), unit)).toBe(true);
    expect(isTextItemVisible(dot(50, -0.005), unit)).toBe(true);
    expect(isTextItemVisible(dot(50, -0.02), unit)).toBe(false);
    expect(isTextItemVisible(dot(50, 100.02), unit)).toBe(false);
  });

  it("follows the transform axes for mirrored and rotated horizontal text", () => {
    const right = [0, 0, 340, 792];
    expect(isTextItemVisible(make({ transform: [18, 0, 0, 18, 300, 700], width: 100, height: 18 }), right)).toBe(false);
    // x-mirrored text advances left along u=(-1, 0), so its centroid is at (250, 704.5).
    expect(isTextItemVisible(make({ transform: [-18, 0, 0, 18, 300, 700], width: 100, height: 18 }), right)).toBe(true);
    expect(isTextItemVisible(make({ transform: [-18, 0, 0, 18, 300, 700], width: 100, height: 18 }), [260, 0, 612, 792])).toBe(false);
    const top = [0, 700, 612, 792];
    expect(isTextItemVisible(make({ transform: [18, 0, 0, 18, 300, 700], width: 100, height: 18 }), top)).toBe(true);
    // y-flipped glyphs hang below the baseline: centroid (350, 695.5).
    expect(isTextItemVisible(make({ transform: [18, 0, 0, -18, 300, 700], width: 100, height: 18 }), top)).toBe(false);
    // 90°-rotated text advances upward along u=(0, 1): centroid (295.5, 150).
    expect(isTextItemVisible(make({ transform: [0, 12, -12, 0, 300, 100], width: 100, height: 18 }), [0, 0, 298, 400])).toBe(true);
    expect(isTextItemVisible(make({ transform: [0, 12, -12, 0, 300, 100], width: 100, height: 18 }), [0, 0, 298, 120])).toBe(false);
  });

  it("advances downward along -v for vertical (ttb) text", () => {
    const vertical = make({ dir: "ttb", transform: [18, 0, 0, 18, 300, 700], width: 18, height: 100 });
    // Centroid is (304.5, 650): the run goes down from the baseline origin.
    expect(isTextItemVisible(vertical, [0, 0, 612, 660])).toBe(true);
    expect(isTextItemVisible(vertical, [0, 655, 612, 792])).toBe(false);
    // Same numbers read as horizontal text would still be visible in that view.
    expect(isTextItemVisible(make({ transform: [18, 0, 0, 18, 300, 700], width: 18, height: 100 }), [0, 655, 612, 792])).toBe(true);
    expect(isTextItemVisible(make({ dir: "ttb", transform: [18, 0, 0, 18, 300, 150], width: 18, height: 120 }), [0, 100, 612, 792])).toBe(false);
    expect(isTextItemVisible(make({ dir: "ttb", transform: [18, 0, 0, 18, 300, 180], width: 18, height: 120 }), [0, 100, 612, 792])).toBe(true);
  });

  it("falls back to the baseline origin when dimensions, axes or transform components are unusable", () => {
    const area = [0, 0, 100, 100];
    const at = (x: number, y: number, extra: Record<string, unknown> = {}) => make({ transform: [10, 0, 0, 10, x, y], width: 60, height: 12, ...extra });
    for (const bad of [NaN, Infinity, -Infinity, -1, "12", null, undefined]) {
      expect(isTextItemVisible(at(50, 50, { width: bad }), area)).toBe(true);
      expect(isTextItemVisible(at(150, 50, { width: bad }), area)).toBe(false);
      expect(isTextItemVisible(at(50, 50, { height: bad }), area)).toBe(true);
      expect(isTextItemVisible(at(50, 150, { height: bad }), area)).toBe(false);
    }
    // Zero-length axes cannot define an advance or height direction.
    expect(isTextItemVisible(make({ transform: [0, 0, 0, 10, 50, 50], width: 80 }), area)).toBe(true);
    expect(isTextItemVisible(make({ transform: [0, 0, 0, 10, 150, 50], width: 80 }), area)).toBe(false);
    expect(isTextItemVisible(make({ transform: [10, 0, 0, 0, 50, 50], width: 80 }), area)).toBe(true);
    expect(isTextItemVisible(make({ transform: [10, 0, 0, 0, 150, 50], width: 80 }), area)).toBe(false);
    expect(isTextItemVisible(make({ transform: [0, 0, 0, 0, 50, 50] }), area)).toBe(true);
    expect(isTextItemVisible(make({ transform: [0, 0, 0, 0, 150, 50] }), area)).toBe(false);
    // NaN or non-numeric transform components degrade to the finite baseline origin.
    expect(isTextItemVisible(make({ transform: [NaN, 0, 0, 10, 50, 50] }), area)).toBe(true);
    expect(isTextItemVisible(make({ transform: [NaN, NaN, NaN, NaN, 50, 50] }), area)).toBe(true);
    expect(isTextItemVisible(make({ transform: [10, 0, 0, NaN, 50, 50] }), area)).toBe(true);
    expect(isTextItemVisible(make({ transform: [10, 0, 0, 10, 150, 50] }), area)).toBe(false);
    expect(isTextItemVisible(make({ transform: [NaN, NaN, NaN, NaN, 150, 50] }), area)).toBe(false);
    for (const bad of [null, undefined, "10,0,0,10,50,50", {}, [10, 0, 0, 10, 50], [10, 0, 0, 10], [10, 0, 0, 10, 50, NaN], [10, 0, 0, 10, NaN, 50]]) {
      expect(isTextItemVisible(make({ transform: bad }), area)).toBe(false);
    }
  });
});

describe("visible text extracted with PDF.js", () => {
  it("keeps text from the two-page public fixture", async () => {
    const pdf = await loadPdf(fixture("two-pages.pdf"));
    try {
      expect(pdf.numPages).toBe(2);
      const expected = ["PAGE ONE Probability", "PAGE TWO Conditional Probability"];
      for (let number = 1; number <= 2; number++) {
        const page = await pdf.getPage(number);
        expect(page.view).toEqual([0, 0, 612, 792]);
        const content = await page.getTextContent();
        expect(content.items.filter(entry => isTextItemVisible(entry, page.view))).toHaveLength(1);
        expect(visibleText(content.items, page.view)).toBe(expected[number - 1]);
        page.cleanup();
      }
    } finally { await pdf.destroy(); }
  });

  it("leaves the scanned image fixture with no visible text so OCR fallback runs", async () => {
    const pdf = await loadPdf(fixture("scanned.pdf"));
    try {
      const page = await pdf.getPage(1);
      const content = await page.getTextContent();
      expect(visibleText(content.items, page.view)).toBe("");
    } finally { await pdf.destroy(); }
  });

  it("keeps visible text and drops clipped glyph bodies from a cropped page", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.setCropBox(100, 100, 300, 300);
    page.drawText("KEEP", { x: 120, y: 200, size: 12, font });
    page.drawText("CLIPPED", { x: 20, y: 700, size: 12, font });
    page.drawText("M", { x: 399, y: 200, size: 20, font });
    page.drawText("TOP EDGE", { x: 150, y: 399, size: 20, font });
    const pdf = await loadPdf(await doc.save());
    try {
      const loaded = await pdf.getPage(1);
      expect(loaded.view).toEqual([100, 100, 400, 400]);
      const content = await loaded.getTextContent();
      const raw = content.items.filter(entry => "str" in entry).map(entry => (entry as { str: string }).str);
      expect(raw).not.toContain("CLIPPED");
      // PDF.js keeps items whose baseline start is inside the view even when the glyph body is not...
      expect(raw).toContain("M");
      expect(raw).toContain("TOP EDGE");
      // ...while the glyph-box estimate places both past the visible crop edge.
      for (const clipped of ["M", "TOP EDGE", "CLIPPED"]) {
        expect(content.items.some(entry => "str" in entry && (entry as { str: string }).str === clipped && isTextItemVisible(entry, loaded.view))).toBe(false);
      }
      expect(visibleText(content.items, loaded.view)).toBe("KEEP");
      loaded.cleanup();
    } finally { await pdf.destroy(); }
  });

  it("handles non-zero and negative media/crop offsets and falls back to MediaBox for empty intersections", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const shifted = doc.addPage([600, 800]);
    shifted.setMediaBox(-100, -100, 600, 800);
    shifted.setCropBox(-50, -20, 300, 200);
    shifted.drawText("KEEP", { x: 0, y: 50, size: 12, font });
    shifted.drawText("OUTSIDE", { x: -200, y: 50, size: 12, font });
    shifted.drawText("BELOW", { x: 0, y: -60, size: 12, font });
    const disjoint = doc.addPage([612, 792]);
    disjoint.setCropBox(700, 900, 100, 100);
    disjoint.drawText("MEDIABOX", { x: 72, y: 700, size: 12, font });
    const pdf = await loadPdf(await doc.save());
    try {
      const first = await pdf.getPage(1);
      expect(first.view).toEqual([-50, -20, 250, 180]);
      expect(visibleText((await first.getTextContent()).items, first.view)).toBe("KEEP");
      const second = await pdf.getPage(2);
      expect(second.view).toEqual([0, 0, 612, 792]);
      expect(visibleText((await second.getTextContent()).items, second.view)).toBe("MEDIABOX");
    } finally { await pdf.destroy(); }
  });

  it("keeps the same visible text on 0/90/180/270 rotated pages and matches rotated viewport mapping", async () => {
    const rotations = [0, 90, 180, 270];
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (const rotation of rotations) {
      const page = doc.addPage([612, 792]);
      page.setCropBox(100, 50, 400, 350);
      page.setRotation(degrees(rotation));
      page.drawText("KEEP", { x: 120, y: 200, size: 12, font });
      page.drawText("HIDDEN", { x: 20, y: 700, size: 12, font });
      page.drawText("M", { x: 499, y: 200, size: 20, font });
      page.drawText("TOP EDGE", { x: 150, y: 399, size: 20, font });
    }
    const pdf = await loadPdf(await doc.save());
    try {
      for (let number = 1; number <= rotations.length; number++) {
        const rotation = rotations[number - 1];
        const page = await pdf.getPage(number);
        expect(page.rotate).toBe(rotation);
        expect(page.view).toEqual([100, 50, 500, 400]);
        const content = await page.getTextContent();
        expect(visibleText(content.items, page.view)).toBe("KEEP");
        const viewport = page.getViewport({ scale: 1, rotation });
        expect([viewport.width, viewport.height]).toEqual(rotation % 180 === 0 ? [400, 350] : [350, 400]);
        for (const raw of content.items) {
          if (!("str" in raw)) continue;
          const entry = raw as unknown as GeometryItem;
          const [cx, cy] = estimatedCentroid(entry);
          const [px, py] = viewport.convertToViewportPoint(cx, cy);
          const inViewport = px >= -0.01 && px <= viewport.width + 0.01 && py >= -0.01 && py <= viewport.height + 0.01;
          expect(inViewport).toBe(isTextItemVisible(raw, page.view));
        }
        page.cleanup();
      }
    } finally { await pdf.destroy(); }
  });

  it("keeps upside-down text drawn with negative transform axes", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([612, 792]);
    page.drawText("UPSIDE DOWN", { x: 300, y: 300, size: 18, font, rotate: degrees(180) });
    const pdf = await loadPdf(await doc.save());
    try {
      const loaded = await pdf.getPage(1);
      const content = await loaded.getTextContent();
      expect(content.items).toHaveLength(1);
      const entry = content.items[0] as unknown as GeometryItem;
      expect(entry.str).toBe("UPSIDE DOWN");
      expect(entry.transform[0]).toBeLessThan(0);
      expect(entry.transform[3]).toBeLessThan(0);
      expect(isTextItemVisible(content.items[0], loaded.view)).toBe(true);
      expect(visibleText(content.items, loaded.view)).toBe("UPSIDE DOWN");
    } finally { await pdf.destroy(); }
  });
});
