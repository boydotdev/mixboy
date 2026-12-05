const STUDIO_OPUS_PARAMETERS: Readonly<Record<string, string>> = {
  stereo: "1",
  "sprop-stereo": "1",
  maxaveragebitrate: "510000",
  maxplaybackrate: "48000",
  usedtx: "0",
  useinbandfec: "0",
  cbr: "1",
  minptime: "10",
};

function mergeFmtp(existing: string): string {
  const parameters = new Map<string, string>();
  for (const part of existing.split(";")) {
    const [rawKey, ...rawValue] = part.trim().split("=");
    const key = rawKey?.trim().toLowerCase();
    if (!key) continue;
    parameters.set(key, rawValue.join("=").trim());
  }
  for (const [key, value] of Object.entries(STUDIO_OPUS_PARAMETERS)) {
    parameters.set(key, value);
  }
  return [...parameters].map(([key, value]) => value ? `${key}=${value}` : key).join(";");
}

/**
 * WebRTC's default music send is commonly a low-bitrate, mono-preferred Opus
 * stream. Advertise the receiver settings MixBoy needs for its compatibility
 * fallback: stereo, the codec's maximum music bitrate, and 10 ms packets.
 */
export function preferStudioOpus(
  description: RTCSessionDescriptionInit,
): RTCSessionDescriptionInit {
  const sdp = description.sdp;
  if (!sdp) return description;
  const newline = sdp.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = sdp.endsWith(newline);
  const lines = sdp.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();

  const audioStart = lines.findIndex((line) => line.startsWith("m=audio "));
  if (audioStart < 0) return description;
  const audioEnd = lines.findIndex((line, index) => index > audioStart && line.startsWith("m="));
  const sectionEnd = audioEnd < 0 ? lines.length : audioEnd;
  const opusPayload = lines
    .slice(audioStart, sectionEnd)
    .map((line) => /^a=rtpmap:(\d+)\s+opus\/48000\/2(?:\s|$)/i.exec(line)?.[1])
    .find(Boolean);
  if (!opusPayload) return description;

  const fmtpPrefix = `a=fmtp:${opusPayload}`;
  const fmtpIndex = lines.findIndex(
    (line, index) => index > audioStart && index < sectionEnd &&
      line.toLowerCase().startsWith(`${fmtpPrefix.toLowerCase()} `),
  );
  const existingFmtp = fmtpIndex >= 0 ? lines[fmtpIndex].slice(fmtpPrefix.length).trim() : "";
  const fmtpLine = `${fmtpPrefix} ${mergeFmtp(existingFmtp)}`;
  if (fmtpIndex >= 0) lines[fmtpIndex] = fmtpLine;
  else lines.splice(sectionEnd, 0, fmtpLine);

  const refreshedAudioEnd = lines.findIndex(
    (line, index) => index > audioStart && line.startsWith("m="),
  );
  const refreshedSectionEnd = refreshedAudioEnd < 0 ? lines.length : refreshedAudioEnd;
  for (const [attribute, value] of [["a=ptime:", "a=ptime:10"], ["a=maxptime:", "a=maxptime:10"]] as const) {
    const index = lines.findIndex(
      (line, lineIndex) => lineIndex > audioStart && lineIndex < refreshedSectionEnd &&
        line.toLowerCase().startsWith(attribute),
    );
    if (index >= 0) lines[index] = value;
    else lines.splice(refreshedSectionEnd, 0, value);
  }

  return {
    ...description,
    sdp: `${lines.join(newline)}${trailingNewline ? newline : ""}`,
  };
}
