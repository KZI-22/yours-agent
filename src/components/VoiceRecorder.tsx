import { useCallback, useEffect, useRef, useState } from "react";
import { Check, LoaderCircle, X } from "lucide-react";
import * as api from "../api";
import { encodeWav, formatClock, MicCapture, micErrorMessage } from "../voice/audio";

const MAX_RECORDING_MS = 5 * 60_000;
const BARS = 48;

/**
 * Dictation bar that replaces the textarea while recording. The transcript is
 * handed back for the user to review and edit; nothing is sent automatically.
 */
export function VoiceRecorder({
  onText,
  onCancel,
  onError,
}: {
  onText: (text: string) => void;
  onCancel: () => void;
  onError: (message: string) => void;
}) {
  const [phase, setPhase] = useState<"starting" | "recording" | "transcribing">("starting");
  const [elapsed, setElapsed] = useState(0);
  const [levels, setLevels] = useState<number[]>(() => Array(BARS).fill(0));
  const mic = useRef<MicCapture | null>(null);
  const chunks = useRef<Float32Array[]>([]);
  const startedAt = useRef(0);
  const finished = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const finishRef = useRef<() => void>(() => undefined);
  const callbacks = useRef({ onText, onCancel, onError });
  callbacks.current = { onText, onCancel, onError };

  const finish = useCallback(async () => {
    if (finished.current || !mic.current) return;
    finished.current = true;
    const capture = mic.current;
    capture.close();
    mic.current = null;
    const recorded = chunks.current;
    chunks.current = [];
    if (recorded.length === 0 || Date.now() - startedAt.current < 400) {
      callbacks.current.onError("录音太短了");
      callbacks.current.onCancel();
      return;
    }
    setPhase("transcribing");
    controller.current = new AbortController();
    try {
      const text = await api.transcribeAudio(encodeWav(recorded, capture.sampleRate), controller.current.signal);
      if (text.trim()) callbacks.current.onText(text.trim());
      else {
        callbacks.current.onError("没有识别到内容，请再说一次");
        callbacks.current.onCancel();
      }
    } catch (error) {
      if ((error as Error).name === "AbortError") return;
      callbacks.current.onError((error as Error).message || "语音识别失败");
      callbacks.current.onCancel();
    }
  }, []);
  finishRef.current = () => void finish();

  useEffect(() => {
    let cancelled = false;
    finished.current = false;
    chunks.current = [];
    MicCapture.open((samples, level) => {
      if (finished.current) return;
      chunks.current.push(samples);
      setLevels((previous) => [...previous.slice(1), Math.min(1, level * 9)]);
    })
      .then((capture) => {
        if (cancelled) {
          capture.close();
          return;
        }
        mic.current = capture;
        startedAt.current = Date.now();
        setPhase("recording");
      })
      .catch((error) => {
        if (cancelled) return;
        callbacks.current.onError(micErrorMessage(error));
        callbacks.current.onCancel();
      });
    return () => {
      cancelled = true;
      finished.current = true;
      mic.current?.close();
      mic.current = null;
      controller.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (phase !== "recording") return;
    const timer = window.setInterval(() => {
      const value = Date.now() - startedAt.current;
      setElapsed(value);
      if (value >= MAX_RECORDING_MS) finishRef.current();
    }, 200);
    return () => window.clearInterval(timer);
  }, [phase]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        callbacks.current.onCancel();
      } else if (event.key === "Enter" && phase === "recording") {
        event.preventDefault();
        finishRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase]);

  return (
    <div className={`voice-recorder is-${phase}`} role="group" aria-label="语音输入">
      <button type="button" className="voice-recorder-btn" onClick={() => callbacks.current.onCancel()} aria-label="取消语音输入" title="取消（Esc）">
        <X size={16} />
      </button>
      <div className="voice-recorder-wave" aria-hidden="true">
        {levels.map((level, index) => (
          <span key={index} style={{ transform: `scaleY(${Math.max(0.08, level)})` }} />
        ))}
      </div>
      <span className="voice-recorder-status" role="status">
        {phase === "starting" ? "正在打开麦克风…" : phase === "transcribing" ? "正在识别…" : formatClock(elapsed)}
      </span>
      <button
        type="button"
        className="voice-recorder-btn is-primary"
        onClick={() => finishRef.current()}
        disabled={phase !== "recording"}
        aria-label="完成并转成文字"
        title="完成（Enter）"
      >
        {phase === "transcribing" ? <LoaderCircle size={16} className="spin" /> : <Check size={16} strokeWidth={2.4} />}
      </button>
    </div>
  );
}
