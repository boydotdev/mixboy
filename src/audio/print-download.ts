import JSZip from "jszip";
import type { PrintFile } from "./recorder";

/**
 * Package multiple printed WAV files into a single ZIP. The archive is written
 * in STORE mode (no compression) because 24-bit PCM is effectively incom­pressible
 * and re-DEFLATE-ing it would only burn CPU for no size win — the audio bytes are
 * copied verbatim. Filenames are already collision-safe (numbered stems plus
 * `master.wav`), so no in-archive renaming is needed.
 */
export function buildPrintZip(files: readonly PrintFile[]): Promise<Blob> {
  const zip = new JSZip();
  for (const file of files) {
    zip.file(file.filename, file.buffer, { compression: "STORE" });
  }
  return zip.generateAsync({ type: "blob", mimeType: "application/zip", compression: "STORE" });
}

/** Estimate the byte size of a STORE-mode ZIP holding these WAVs (headers + data). */
export function estimateZipBytes(files: readonly PrintFile[]): number {
  // Local header ~30 bytes + name, data verbatim, central dir ~46 bytes + name,
  // plus a 22-byte end record. A small constant per entry is plenty for a hint.
  return files.reduce((total, file) => total + file.buffer.byteLength + file.filename.length * 2 + 98, 22);
}
