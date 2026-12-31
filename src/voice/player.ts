import { synthesizeSpeech } from "../api";
import { audioContext } from "./audio";

interface Item {
  text: string;
  audio?: Promise<AudioBuffer | null>;
}

const PREFETCH = 2;

/**
 * Speaks text chunks in order. Each chunk is synthesized by the configured TTS
 * model; up to two upcoming chunks are fetched while the current one plays so
 * sentences follow each other without gaps. `stop()` cancels everything, which
 * is how barge-in interrupts a reply.
 */
export class SpeechPlayer {
  private queue: Item[] = [];
  private source: AudioBufferSourceNode | null = null;
  private controller = new AbortController();
  private running = false;
  private idleWaiters: (() => void)[] = [];
  private readonly analyser: AnalyserNode;
  private readonly samples: Uint8Array<ArrayBuffer>;

  onSpeakingChange?: (speaking: boolean) => void;
  onError?: (message: string) => void;

  constructor(private readonly context: AudioContext = audioContext()) {
    this.analyser = context.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.connect(context.destination);
    this.samples = new Uint8Array(this.analyser.fftSize);
  }

  get busy() {
    return this.running || this.queue.length > 0;
  }

  enqueue(text: string) {
    if (!text.trim()) return;
    this.queue.push({ text });
    this.prefetch();
    if (!this.running) void this.run();
  }

  /** Output loudness, 0-1, for visualizing the voice. */
  level(): number {
    if (!this.source) return 0;
    this.analyser.getByteTimeDomainData(this.samples);
    let sum = 0;
    for (const value of this.samples) {
      const centered = (value - 128) / 128;
      sum += centered * centered;
    }
    return Math.sqrt(sum / this.samples.length);
  }

  stop() {
    this.controller.abort();
    this.controller = new AbortController();
    this.queue = [];
    if (this.source) {
      this.source.onended = null;
      try {
        this.source.stop();
      } catch {
        // not started
      }
      this.source = null;
    }
    if (this.running) {
      this.running = false;
      this.onSpeakingChange?.(false);
    }
    this.resolveIdle();
  }

  /** Resolves once everything queued so far has been spoken (or stopped). */
  idle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  dispose() {
    this.stop();
    this.analyser.disconnect();
  }

  private resolveIdle() {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private prefetch() {
    const signal = this.controller.signal;
    for (const item of this.queue.slice(0, PREFETCH)) {
      item.audio ??= synthesizeSpeech(item.text, signal)
        .then((data) => this.context.decodeAudioData(data))
        .catch((error: Error) => {
          if (!signal.aborted) this.onError?.(error.message || "语音合成失败");
          return null;
        });
    }
  }

  private async run() {
    this.running = true;
    this.onSpeakingChange?.(true);
    const signal = this.controller.signal;
    while (this.queue.length && !signal.aborted) {
      this.prefetch();
      const item = this.queue[0];
      const buffer = await item.audio;
      if (signal.aborted) return;
      this.queue.shift();
      this.prefetch();
      if (!buffer) continue;
      await new Promise<void>((resolve) => {
        const source = this.context.createBufferSource();
        source.buffer = buffer;
        source.connect(this.analyser);
        source.onended = () => {
          if (this.source === source) this.source = null;
          resolve();
        };
        this.source = source;
        source.start();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    if (signal.aborted) return;
    this.running = false;
    this.onSpeakingChange?.(false);
    this.resolveIdle();
  }
}

/** Play a one-off clip, e.g. the TTS test sample in settings. */
export async function playClip(data: ArrayBuffer): Promise<void> {
  const context = audioContext();
  if (context.state === "suspended") await context.resume();
  const buffer = await context.decodeAudioData(data);
  await new Promise<void>((resolve) => {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = () => resolve();
    source.start();
  });
}
