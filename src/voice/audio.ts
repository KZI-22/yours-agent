/**
 * Browser audio plumbing shared by dictation and the voice conversation: one
 * AudioContext, microphone capture through an AudioWorklet, and WAV encoding.
 * Recordings are sent as 16 kHz mono WAV because every OpenAI-compatible
 * transcription server accepts it, unlike WebM/MP4 from MediaRecorder.
 */

let shared: AudioContext | null = null;

export function audioContext(): AudioContext {
  if (!shared || shared.state === "closed") {
    const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    shared = new Context();
  }
  return shared;
}

/** Call from a click handler so Safari lets later playback start without a gesture. */
export function unlockAudio(): AudioContext {
  const context = audioContext();
  if (context.state === "suspended") void context.resume();
  return context;
}

const TAP_PROCESSOR = `
class YoursMicTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2048);
    this.length = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      let offset = 0;
      while (offset < channel.length) {
        const take = Math.min(channel.length - offset, this.buffer.length - this.length);
        this.buffer.set(channel.subarray(offset, offset + take), this.length);
        this.length += take;
        offset += take;
        if (this.length === this.buffer.length) {
          this.port.postMessage(this.buffer.slice(0));
          this.length = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("yours-mic-tap", YoursMicTap);
`;

const loadedContexts = new WeakSet<AudioContext>();

async function ensureTap(context: AudioContext) {
  if (loadedContexts.has(context)) return;
  const url = URL.createObjectURL(new Blob([TAP_PROCESSOR], { type: "application/javascript" }));
  try {
    await context.audioWorklet.addModule(url);
    loadedContexts.add(context);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function micErrorMessage(error: unknown): string {
  const name = (error as DOMException)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "麦克风权限被拒绝，请在浏览器地址栏允许使用麦克风";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "没有找到可用的麦克风";
  if (name === "NotReadableError") return "麦克风被其他应用占用";
  if (!navigator.mediaDevices?.getUserMedia) return "当前浏览器不支持录音（需要 HTTPS 或 localhost）";
  return (error as Error)?.message || "无法打开麦克风";
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

export type FrameHandler = (samples: Float32Array, level: number) => void;

/** A live microphone feeding ~40 ms PCM frames (at the context's sample rate) to a callback. */
export class MicCapture {
  private constructor(
    readonly context: AudioContext,
    private readonly stream: MediaStream,
    private readonly source: MediaStreamAudioSourceNode,
    private readonly node: AudioWorkletNode,
    private readonly sink: GainNode,
  ) {}

  get sampleRate() {
    return this.context.sampleRate;
  }

  static async open(onFrame: FrameHandler): Promise<MicCapture> {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error(micErrorMessage(null));
    const context = audioContext();
    // Some browsers only settle resume() after a gesture; frames start flowing once it does.
    if (context.state === "suspended") void context.resume();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    try {
      await ensureTap(context);
      const source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, "yours-mic-tap");
      // The worklet must reach the destination to be pulled; a muted gain keeps it silent.
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(node).connect(sink).connect(context.destination);
      node.port.onmessage = (event: MessageEvent<Float32Array>) => onFrame(event.data, rms(event.data));
      return new MicCapture(context, stream, source, node, sink);
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
  }

  set muted(value: boolean) {
    for (const track of this.stream.getAudioTracks()) track.enabled = !value;
  }

  close() {
    this.node.port.onmessage = null;
    try {
      this.source.disconnect();
      this.node.disconnect();
      this.sink.disconnect();
    } catch {
      // already disconnected
    }
    for (const track of this.stream.getTracks()) track.stop();
  }
}

/** Downsample by box-averaging (a cheap low-pass) and encode 16-bit mono WAV. */
export function encodeWav(chunks: readonly Float32Array[], inputRate: number, outputRate = 16_000): Blob {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const input = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    input.set(chunk, offset);
    offset += chunk.length;
  }
  const ratio = inputRate / outputRate;
  const length = ratio > 1 ? Math.floor(total / ratio) : total;
  const rate = ratio > 1 ? outputRate : inputRate;
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);
  const write = (position: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(position + i, text.charCodeAt(i));
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + length * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i += 1) {
    let sample: number;
    if (ratio > 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(total, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j += 1) sum += input[j];
      sample = sum / Math.max(1, end - start);
    } else {
      sample = input[i];
    }
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export function formatClock(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
