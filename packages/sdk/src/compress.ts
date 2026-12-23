/**
 * Client-side image compression for @ftd/sdk uploads.
 *
 * Raster images (jpeg, png, webp, ...) are resized and re-encoded to WebP in
 * the browser before they leave the client, which usually cuts the upload size
 * dramatically. Compression never applies to SVG or GIF (animation/transparency
 * semantics would be lost) and is skipped entirely in Node.js where no canvas
 * exists - the file is then uploaded untouched.
 */

/** Resized to this width at most (aspect ratio preserved). */
export const DEFAULT_MAX_WIDTH = 1920;
/** WebP encoder quality, 0..1. */
export const DEFAULT_QUALITY = 0.82;

export type CompressionSupport =
  | { supported: true; mode: "offscreen" | "htmlcanvas" }
  | { supported: false; mode: null };

export function compressionSupport(): CompressionSupport {
  if (typeof OffscreenCanvas === "function" && typeof createImageBitmap === "function") {
    return { supported: true, mode: "offscreen" };
  }
  if (
    typeof document !== "undefined" &&
    typeof document.createElement === "function" &&
    typeof createImageBitmap === "function"
  ) {
    return { supported: true, mode: "htmlcanvas" };
  }
  return { supported: false, mode: null };
}

/** Files that profit from WebP re-encoding; SVG and GIF keep their original format. */
export function isCompressibleImage(contentType: string): boolean {
  if (!contentType.startsWith("image/")) return false;
  return !/image\/(svg\+xml|gif)/.test(contentType);
}

interface CompressOptions {
  maxWidth?: number;
  quality?: number;
}

function targetSize(width: number, height: number, maxWidth: number): { width: number; height: number } {
  if (width <= maxWidth) return { width, height };
  return { width: maxWidth, height: Math.max(1, Math.round((height * maxWidth) / width)) };
}

/**
 * Returns the WebP re-encode, or `null` when compression is impossible or
 * would not shrink the file (caller then uploads the original bytes).
 */
export async function compressToWebP(blob: Blob, options: CompressOptions = {}): Promise<Blob | null> {
  const support = compressionSupport();
  if (!support.supported || !isCompressibleImage(blob.type)) return null;
  const maxWidth = options.maxWidth ?? DEFAULT_MAX_WIDTH;
  const quality = options.quality ?? DEFAULT_QUALITY;

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return null; // undecodable image: upload as-is
  }
  try {
    const { width, height } = targetSize(bitmap.width, bitmap.height, maxWidth);

    let encoded: Blob | null = null;
    if (support.mode === "offscreen") {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, width, height);
      encoded = await canvas.convertToBlob({ type: "image/webp", quality });
    } else {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, width, height);
      encoded = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", quality));
    }

    if (!encoded || encoded.size <= 0 || encoded.size >= blob.size) return null;
    return encoded;
  } finally {
    bitmap.close();
  }
}
