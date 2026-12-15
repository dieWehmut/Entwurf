import { Buffer, File as NodeFile } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readStyleReference, STYLE_REFERENCE_LIMIT } from "./style-reference";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function png(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(PNG_SIGNATURE);
  return bytes;
}

function image(bytes: Uint8Array, type = "image/png", name = "reference.png"): File {
  return new NodeFile([bytes.slice()], name, { type }) as unknown as File;
}

function mockDecoder(width = 640, height = 480) {
  const close = vi.fn();
  const createImageBitmap = vi.fn(async () => ({ width, height, close }));
  vi.stubGlobal("createImageBitmap", createImageBitmap);
  return { createImageBitmap, close };
}

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("readStyleReference", () => {
  it("returns exactly the canonical payload for a valid PNG", async () => {
    const { close } = mockDecoder();
    const bytes = png(64);
    const result = await readStyleReference(image(bytes, "image/png", "/private/secret.png"));

    expect(result).toEqual({
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mime_type: "image/png",
      base64: Buffer.from(bytes).toString("base64"),
    });
    expect(Object.keys(result).sort()).toEqual(["base64", "mime_type", "sha256"]);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(close).toHaveBeenCalled();
  });

  it("detects PNG, JPEG and WebP from bytes when the MIME type is missing", async () => {
    mockDecoder();
    const jpeg = new Uint8Array(32);
    jpeg.set([0xff, 0xd8, 0xff]);
    const webp = new Uint8Array(32);
    webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

    await expect(readStyleReference(image(png(32), ""))).resolves.toMatchObject({ mime_type: "image/png" });
    await expect(readStyleReference(image(jpeg, ""))).resolves.toMatchObject({ mime_type: "image/jpeg" });
    await expect(readStyleReference(image(webp, ""))).resolves.toMatchObject({ mime_type: "image/webp" });
  });

  it("rejects MIME types outside PNG, JPEG and WebP", async () => {
    const bytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    await expect(readStyleReference(image(bytes, "image/gif"))).rejects.toThrow(/PNG、JPEG 或 WebP/);
  });

  it("rejects a label that does not match the image bytes", async () => {
    const { createImageBitmap } = mockDecoder();
    const jpeg = new Uint8Array(32);
    jpeg.set([0xff, 0xd8, 0xff]);
    await expect(readStyleReference(image(jpeg, "image/png"))).rejects.toThrow(/文件类型不符/);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it("rejects empty and larger than 4 MiB files", async () => {
    await expect(readStyleReference(image(new Uint8Array(0)))).rejects.toThrow(/不能为空/);
    await expect(readStyleReference(image(new Uint8Array(STYLE_REFERENCE_LIMIT + 1)))).rejects.toThrow(/4 MiB/);
  });

  it("rejects images the browser cannot decode", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn().mockRejectedValue(new Error("broken image")));
    await expect(readStyleReference(image(png(32)))).rejects.toThrow(/无法解码/);
  });

  it("rejects images above 25 megapixels and closes the bitmap", async () => {
    const { close } = mockDecoder(5000, 5001);
    await expect(readStyleReference(image(png(32)))).rejects.toThrow(/2500 万像素/);
    expect(close).toHaveBeenCalled();
  });

  it("encodes large images in chunks without overflowing the call stack", async () => {
    mockDecoder();
    const bytes = png(200_000);
    const result = await readStyleReference(image(bytes));
    expect(result.base64).toBe(Buffer.from(bytes).toString("base64"));
  });
});
