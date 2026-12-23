"use client";

import { createFtdClient, type UploadResult } from "ftd-sdk";
import { useState } from "react";

/**
 * Direct-to-provider uploads through the FTD hub.
 *
 * - Raster images are compressed to WebP in the browser (OffscreenCanvas) so
 *   the original pixel data never needs a host-side optimizer.
 * - The bytes go straight from the browser to the chosen bucket (Cloudflare R2
 *   / Backblaze B2 via presigned PUT, Cloudinary via signed POST) - FTD never
 *   proxies them.
 *
 * The app key is a scoped `ftd_app_...` key with `storage:write`; create one in
 * the hub dashboard (SDK & Keys) - never the admin key.
 */
export function ZeroCostUploader() {
  const [result, setResult] = useState<UploadResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const ftd = createFtdClient({
        hubUrl: process.env.NEXT_PUBLIC_FTD_HUB_URL!,
        apiKey: process.env.NEXT_PUBLIC_FTD_APP_KEY!,
      });
      const uploaded = await ftd.upload(file, { folder: "site" });
      setResult(uploaded);
    } catch (err) {
      setError(err instanceof Error ? err.message : "upload failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-xl border border-zinc-200 p-4">
      <input
        type="file"
        accept="image/*"
        onChange={onFileChange}
        disabled={busy}
        className="block text-sm text-zinc-600 file:mr-3 file:rounded-md file:border-0 file:bg-zinc-900 file:px-3 file:py-2 file:text-sm file:font-medium file:text-white"
      />
      <p className="mt-2 text-xs text-zinc-500">
        Images are compressed to WebP in the browser and uploaded directly to the storage pool (zero proxy, zero egress
        on R2).
      </p>
      {busy && <p className="mt-3 text-sm text-zinc-500">Uploading…</p>}
      {result && (
        <div className="mt-3 rounded-lg bg-emerald-50 p-3 text-sm">
          Uploaded to <strong>{result.provider}</strong>.{" "}
          {result.compressionSavedPercent > 0 && <>WebP saved {result.compressionSavedPercent}%. </>}
          <a href={result.publicUrl} className="break-all font-mono text-xs underline" target="_blank" rel="noreferrer">
            {result.publicUrl}
          </a>
        </div>
      )}
      {error && <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    </div>
  );
}
