import { describe, expect, it } from "vitest";
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber } from "pdf-lib";
import { assembleBook, maxBookPages, planStudyEdition, runStudyQueue, saveStudyPdf, studyPdf, type StudyPlan } from "./study-edition";

const plan = (options: Partial<StudyPlan> = {}) => planStudyEdition({
  instruction: "平面几何", custom: "", count: 3, format: "handout",
  material: "", styleId: "concept-diagram", ...options,
});
const documents = (n: number) => Array.from({ length: n }, (_, i) =>
  "【资料 " + (i + 1) + "】单元" + (i + 1) + ".pdf\r\n[" + (i + 1) + "号要点]").join("\r\n\r\n");
const pixel = {
  title: "定理与图示", mimeType: "image/png", width: 1, height: 1,
  bytes: Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c => c.charCodeAt(0)),
};

describe("study editions", () => {
  it("keeps the whole mind map on one original and respects style instructions", () => {
    const sheets = plan({ format: "mind-map", count: 12, custom: "少用缩写", material: documents(3) });
    expect(sheets).toHaveLength(1);
    expect(sheets[0].prompt).toContain("4∶3");
    expect(sheets[0].prompt).toContain("少用缩写");
    expect(sheets[0].prompt).toContain("[3号要点]");
    expect(sheets[0].prompt).not.toContain("全册");
  });
  it.each(["handout", "review"] as const)("isolates each file for a full %s volume", format => {
    const sheets = plan({ format, material: documents(16), count: 16 });
    expect(sheets).toHaveLength(16);
    sheets.forEach((page, i) => {
      expect(page.title).toBe("单元" + (i + 1));
      expect(page.prompt.match(/\[\d+号要点\]/g)).toEqual(["[" + (i + 1) + "号要点]"]);
      expect(page.prompt).toContain((i + 1) + " / 16");
    });
  });
  it("keeps one sheet per selected file even when course text contains source labels", () => {
    const files = Array.from({length: 14}, (_, i) => ({
      title: "课件 " + (i + 1), body: "[唯一专题" + i + "]\n【资料 999】这是原文中的标题",
    }));
    const sheets = plan({ format: "review", material: "文本边界示例", documents: files, count: 14 });
    expect(sheets.map(page => page.title)).toEqual(files.map(item => item.title));
    sheets.forEach((sheet, i) => {
      expect(sheet.prompt).toContain(files[i].body);
      expect(sheet.prompt.match(/唯一专题\d+/g)).toEqual(["唯一专题" + i]);
    });
  });
  it("groups extra documents once in picker order without dropping any", () => {
    const found = plan({ material: documents(11) }).flatMap(s => s.prompt.match(/\[\d+号要点\]/g));
    expect(found).toEqual(documents(11).match(/\[\d+号要点\]/g));
  });
  it("gives every file a page before splitting the longest file by code point", () => {
    const material = "【资料 1】甲\n开始" + "🟩".repeat(1301) + "结束\n【资料 2】乙\n短文";
    const sheets = plan({ material, count: 5 });
    expect(sheets[0].prompt).toContain("开始");
    expect(sheets[3].prompt).toContain("结束");
    expect(sheets[4].prompt).toContain("短文");
    const joined = sheets.map(s => s.prompt).join("");
    expect(joined.match(/🟩/gu)).toHaveLength(1301);
    expect(joined).not.toMatch(/[\uD800-\uDFFF]/u);
  });
  it("assigns a distinct objective to each page of a short, single-topic volume", () => {
    const sheets = plan({ count: 16 });
    const objectives = sheets.map(x => x.prompt.split("\n\n")[3]);
    expect(new Set(objectives).size).toBe(16);
    expect(sheets[0].prompt).toContain("题图");
  });
  it.each([0, 1, 2.7, 17, NaN])("rejects invalid book length %s before dispatch", count => {
    expect(() => plan({ count })).toThrow("2 至 16");
  });
  it("rejects empty, truncated or oversized web prompts", () => {
    expect(() => plan({ instruction: " " })).toThrow("主题");
    expect(() => plan({ instruction: "题\0目" })).toThrow("空字符");
    expect(() => plan({ custom: "数".repeat(67000) })).toThrow("太长");
  });
  it("serializes page acknowledgements and stops at the first failure", async () => {
    const trace: string[] = [];
    await expect(runStudyQueue(plan(), async sheet => {
      trace.push(sheet.id);
      await Promise.resolve();
      if (sheet.id === "handout-2") throw new Error("disconnected");
      trace.push("ack");
    })).rejects.toThrow("disconnected");
    expect(trace).toEqual(["handout-1", "ack", "handout-2"]);
    const remaining = plan().slice(1);
    await expect(runStudyQueue(remaining, async sheet => sheet.id)).resolves.toEqual(["handout-2", "handout-3"]);
    await expect(runStudyQueue([...remaining, ...remaining], async () => 1)).rejects.toThrow("重复");
  });
  it("embeds the originals in order with Chinese bookmarks and title metadata", async () => {
    const file = await studyPdf("竞赛几何", [pixel, { ...pixel, title: "变式" }]);
    expect(file.type).toBe("application/pdf");
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(file);
    });
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(2);
    expect(pdf.getTitle()).toBe("竞赛几何");
    const outline = pdf.catalog.lookup(PDFName.of("Outlines"), PDFDict);
    expect(outline.lookup(PDFName.of("Count"), PDFNumber).asNumber()).toBe(2);
    for (const [key, name] of [["First", "定理与图示"], ["Last", "变式"]]) {
      const bookmark = outline.lookup(PDFName.of(key), PDFDict);
      expect(bookmark.lookup(PDFName.of("Title"), PDFHexString).decodeText()).toBe(name);
    }
  });
  it("combines 44 originals without extending the generation queue or reading pages concurrently", async () => {
    let busy = false;
    const reads: number[] = [];
    const file = await assembleBook("数学竞赛合订本", 44, async index => {
      expect(busy).toBe(false);
      busy = true;
      await Promise.resolve();
      reads.push(index);
      busy = false;
      return { ...pixel, title: "专题 " + (index + 1) };
    }, { numberPages: true });
    expect(reads).toEqual(Array.from({ length: 44 }, (_, i) => i));
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(file);
    });
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(44);
    const outline = pdf.catalog.lookup(PDFName.of("Outlines"), PDFDict);
    expect(outline.lookup(PDFName.of("Count"), PDFNumber).asNumber()).toBe(44);
    expect(outline.lookup(PDFName.of("Last"), PDFDict).lookup(PDFName.of("Title"), PDFHexString).decodeText()).toBe("专题 44");
  });
  it("cancels between sheets without reading or writing subsequent pages", async () => {
    const controller = new AbortController();
    const seen: number[] = [];
    await expect(assembleBook("测试", 44, async index => {
      seen.push(index);
      if (index === 1) controller.abort();
      return pixel;
    }, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toEqual([0, 1]);
  });
  it("rejects missing, mislabeled, corrupted and mismatched originals without skipping pages", async () => {
    await expect(studyPdf("空", [])).rejects.toThrow("原图");
    await expect(studyPdf("长", Array(maxBookPages + 1).fill(pixel))).rejects.toThrow(String(maxBookPages));
    for (const override of [{ width: 2 }, { height: 0 }, { mimeType: "image/jpeg" }, { bytes: pixel.bytes.slice(0, 3) }]) {
      await expect(studyPdf("图", [pixel, { ...pixel, ...override }])).rejects.toThrow("第 2 页");
    }
    await expect(saveStudyPdf("备课", new Blob(["text"], {type: "text/plain"}))).rejects.toThrow("PDF");
  });
});
