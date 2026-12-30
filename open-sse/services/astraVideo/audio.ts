import { z } from "zod";
import { interval, MAX_AUDIO_MS } from "./windows.ts";
import { VideoFailure } from "./turn.ts";

const pcmBytesPerMs = 32;
const wavHeaderBytes = 44;
const encodedLength = (size: number) => 4 * Math.ceil((wavHeaderBytes + size) / 3);
const wavPrefix = "data:audio/wav;base64,";
export const audioWindow = interval.extend({
  audio_url: z
    .string()
    .startsWith(wavPrefix)
    .max(wavPrefix.length + encodedLength(MAX_AUDIO_MS * pcmBytesPerMs)),
});
export type AudioWindow = z.infer<typeof audioWindow>;

// The worker emits a canonical 44-byte header, mono signed PCM16 at 16 kHz.
export function alignedAudioParts(
  window: { start_ms: number; end_ms: number },
  audio?: AudioWindow
) {
  const { start_ms: start, end_ms: end } = window;
  if (!audio || audio.start_ms !== start || audio.end_ms !== end || end - start < 13)
    throw new VideoFailure(422);
  const size = (end - start) * pcmBytesPerMs;
  const encoded = audio.audio_url.slice(wavPrefix.length);
  if (!audio.audio_url.startsWith(wavPrefix) || encoded.length !== encodedLength(size))
    throw new VideoFailure(422);
  const data = Buffer.from(encoded, "base64");
  if (
    data.length !== wavHeaderBytes + size ||
    data.toString("base64") !== encoded ||
    data.toString("latin1", 0, 4) !== "RIFF" ||
    data.readUInt32LE(4) !== 36 + size ||
    data.toString("latin1", 8, 16) !== "WAVEfmt " ||
    data.readUInt32LE(16) !== 16 ||
    data.readUInt16LE(20) !== 1 ||
    data.readUInt16LE(22) !== 1 ||
    data.readUInt32LE(24) !== 16000 ||
    data.readUInt32LE(28) !== 32000 ||
    data.readUInt16LE(32) !== 2 ||
    data.readUInt16LE(34) !== 16 ||
    data.toString("latin1", 36, 40) !== "data" ||
    data.readUInt32LE(40) !== size
  )
    throw new VideoFailure(422);
  return [
    { type: "input_text", text: `Audio [${start}, ${end}) ms` },
    { type: "input_audio", audio_url: audio.audio_url },
  ] as const;
}
