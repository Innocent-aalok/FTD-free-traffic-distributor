import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compressToWebP, compressionSupport, isCompressibleImage } from "../src/compress.js";

/**
 * Compression logic without a real canvas: Node has no OffscreenCanvas /
 * createImageBitmap, so the tests stub them. The OffscreenCanvas path (real
 * browsers) and the HTMLCanvasElement fallback (older Safari) are both covered;
 * without the stubs everything degrades to `null` (upload untouched).
 */

class FakeOffscreenCanvas {
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return { drawImage: vi.fn() };
  }
  async convertToBlob(options: { type: string; quality?: number }): Promise<Blob> {
    return new Blob([`webp:${this.width}x${this.height}:q${options.quality ?? "none"}`], { type: options.type });
  }
}

function stubOffscreen(width = 4000, height = 3000): void {
  vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
  vi.stubGlobal("createImageBitmap", async (blob: Blob) => {
    const size = Number(blob.size);
    return { width, height, close: () => undefined, size } as unknown as ImageBitmap;
  });
}

function stubHtmlCanvas(): void {
  vi.stubGlobal("createImageBitmap", async () => ({ width: 4000, height: 3000, close: () => undefined }));
  vi.stubGlobal("document", {
    createElement: () => {
      const ctx = { drawImage: vi.fn() };
      return {
        width: 0,
        height: 0,
        getContext: () => ctx,
        toBlob: (cb: (blob: Blob | null) => void, type: string, quality?: number) => {
          cb(new Blob([`html-canvas-webp:${quality ?? "none"}`], { type }));
        },
      };
    },
  });
}

describe("isCompressibleImage", () => {
  it("accepts raster images and rejects SVG and GIF", () => {
    expect(isCompressibleImage("image/jpeg")).toBe(true);
    expect(isCompressibleImage("image/png")).toBe(true);
    expect(isCompressibleImage("image/webp")).toBe(true);
    expect(isCompressibleImage("image/svg+xml")).toBe(false);
    expect(isCompressibleImage("image/gif")).toBe(false);
    expect(isCompressibleImage("application/pdf")).toBe(false);
  });
});

describe("compressionSupport", () => {
  it("reports Node.js runtimes as unsupported (passthrough)", () => {
    // without stubs, this test file runs in plain Node
    expect(compressionSupport()).toEqual({ supported: false, mode: null });
  });

  it("prefers OffscreenCanvas when available", () => {
    stubOffscreen();
    expect(compressionSupport()).toEqual({ supported: true, mode: "offscreen" });
    vi.unstubAllGlobals();
  });

  it("falls back to HTMLCanvasElement without OffscreenCanvas", () => {
    stubHtmlCanvas();
    expect(compressionSupport()).toEqual({ supported: true, mode: "htmlcanvas" });
    vi.unstubAllGlobals();
  });
});

describe("compressToWebP", () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it("returns null in Node.js (no canvas)", async () => {
    const blob = new Blob(["jpeg-bytes"], { type: "image/jpeg" });
    expect(await compressToWebP(blob)).toBeNull();
  });

  it("returns null for SVG and GIF even with a canvas", async () => {
    stubOffscreen();
    for (const type of ["image/svg+xml", "image/gif"]) {
      expect(await compressToWebP(new Blob(["x"], { type }))).toBeNull();
    }
  });

  it("resizes to maxWidth and re-encodes smaller files as WebP", async () => {
    stubOffscreen(4000, 3000);
    const big = new Blob([new Uint8Array(5000)], { type: "image/jpeg" });
    const out = await compressToWebP(big, { maxWidth: 1920, quality: 0.82 });
    expect(out).not.toBeNull();
    expect(out!.type).toBe("image/webp");
    expect(out!.size).toBeLessThan(big.size);
    // canvas got the scaled dimensions: 4000 -> 1920
    const text = await out!.text();
    expect(text).toContain("1920x1440");
    expect(text).toContain("q0.82");
  });

  it("returns null when the re-encode would not shrink the file", async () => {
    stubOffscreen(100, 100);
    const tiny = new Blob(["abc"], { type: "image/png" }); // 3 bytes vs. longer webp payload
    expect(await compressToWebP(tiny)).toBeNull();
  });

  it("uses the HTMLCanvasElement fallback", async () => {
    stubHtmlCanvas();
    const blob = new Blob([new Uint8Array(500)], { type: "image/png" });
    const out = await compressToWebP(blob, { maxWidth: 1000 });
    expect(out?.type).toBe("image/webp");
    expect(await out?.text()).toContain("html-canvas-webp");
  });

  it("returns null when the image cannot be decoded", async () => {
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
    vi.stubGlobal("createImageBitmap", async () => {
      throw new Error("bad image");
    });
    expect(await compressToWebP(new Blob(["junk"], { type: "image/jpeg" }))).toBeNull();
  });
});
