import { WavEncoderPool } from "./wav-session";
import type {
  EncoderRequest,
  EncoderResponse,
} from "./recorder-messages";

/**
 * Off-thread WAV encoder. It owns a {@link WavEncoderPool} and turns transferred
 * planar Float32 blocks into interleaved 24-bit PCM as they arrive, keeping the
 * UI and audio threads free. Emptied Float32 buffers are transferred back to the
 * caller so the recorder worklet can recycle them. On finish it transfers the
 * complete WAV `ArrayBuffer` back; a RIFF/size-guard overrun is reported as an
 * error rather than corrupting the file.
 */

/**
 * Minimal worker-scope shape — the app tsconfig ships the DOM lib, not WebWorker,
 * and mixing the two produces duplicate-global conflicts, so we type only what we
 * touch here.
 */
interface WorkerScope {
  onmessage: ((event: MessageEvent<EncoderRequest>) => void) | null;
  postMessage(message: EncoderResponse, transfer?: Transferable[]): void;
}

const pool = new WavEncoderPool();
const scope = self as unknown as WorkerScope;

function post(message: EncoderResponse, transfer?: Transferable[]): void {
  scope.postMessage(message, transfer ?? []);
}

scope.onmessage = (event: MessageEvent<EncoderRequest>) => {
  const data = event.data;
  try {
    switch (data.type) {
      case "open":
        pool.open(data.bus, data.sampleRate, data.channels, data.maxDataBytes);
        break;
      case "block": {
        const left = new Float32Array(data.left);
        const right = new Float32Array(data.right);
        pool.block(data.bus, [left, right], data.frames);
        // Hand the raw buffers back so the recorder worklet can reuse them.
        post(
          { type: "recycle", bus: data.bus, left: left.buffer, right: right.buffer },
          [left.buffer, right.buffer],
        );
        break;
      }
      case "finish": {
        const buffer = pool.finish(data.bus);
        post({ type: "wav", bus: data.bus, buffer }, [buffer]);
        break;
      }
      case "abort":
        pool.abort();
        break;
      default:
        break;
    }
  } catch (error) {
    post({
      type: "error",
      bus: "bus" in data ? data.bus : -1,
      message: error instanceof Error ? error.message : "The WAV encoder failed.",
    });
  }
};
