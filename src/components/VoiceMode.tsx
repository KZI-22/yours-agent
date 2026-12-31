import { useCallback, useEffect, useRef, useState } from "react";
import { Hand, Mic, MicOff, PhoneOff } from "lucide-react";
import * as api from "../api";
import type { ChatMessage } from "../types";
import { encodeWav, MicCapture, micErrorMessage } from "../voice/audio";
import { SpeechPlayer } from "../voice/player";
import { SpeechChunker, toSpeech } from "../voice/speech";

type Phase = "starting" | "listening" | "hearing" | "transcribing" | "thinking" | "speaking" | "error";

const PHASE_LABELS: Record<Phase, string> = {
  starting: "正在连接麦克风…",
  listening: "正在聆听",
  hearing: "正在听你说",
  transcribing: "正在识别…",
  thinking: "Yours 正在思考",
  speaking: "Yours 正在说话",
  error: "麦克风不可用",
};

/* Voice activity detection, tuned for ~40 ms frames. */
const PREROLL_FRAMES = 8;
const START_MS = 140;
/** Speaking over Yours needs a louder, longer onset so its own voice cannot trigger barge-in. */
const BARGE_IN_MS = 280;
const END_SILENCE_MS = 850;
const MIN_SPEECH_MS = 280;
const MAX_UTTERANCE_MS = 60_000;

interface Turn {
  startedAt: number;
  consumed: number;
  cancelled: boolean;
}

export function VoiceMode({
  reply,
  modelLabel,
  onSend,
  onInterrupt,
  onClose,
}: {
  /** The newest assistant message (streaming or final). */
  reply: ChatMessage | null;
  modelLabel: string;
  /** Send one transcribed utterance; resolves when the reply stream ends. */
  onSend: (text: string) => Promise<void>;
  /** Abort the reply being generated. */
  onInterrupt: () => void;
  onClose: () => void;
}) {
  const [phase, setPhaseState] = useState<Phase>("starting");
  const [muted, setMuted] = useState(false);
  const [userCaption, setUserCaption] = useState("");
  const [hint, setHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const phaseRef = useRef<Phase>("starting");
  const mutedRef = useRef(false);
  const micRef = useRef<MicCapture | null>(null);
  const playerRef = useRef<SpeechPlayer | null>(null);
  const chunker = useRef(new SpeechChunker());
  const turnRef = useRef<Turn | null>(null);
  const replyRef = useRef(reply);
  replyRef.current = reply;
  const callbacks = useRef({ onSend, onInterrupt });
  callbacks.current = { onSend, onInterrupt };
  const micLevel = useRef(0);
  const orbRef = useRef<HTMLDivElement>(null);

  const vad = useRef({
    noise: 0.006,
    above: 0,
    silence: 0,
    speech: 0,
    total: 0,
    preroll: [] as Float32Array[],
    utterance: null as Float32Array[] | null,
  });

  const setPhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const feed = useCallback((content: string) => {
    const turn = turnRef.current;
    const player = playerRef.current;
    if (!turn || turn.cancelled || !player || content.length <= turn.consumed) return;
    const delta = content.slice(turn.consumed);
    turn.consumed = content.length;
    for (const piece of chunker.current.push(delta)) player.enqueue(piece);
  }, []);

  /** Only the assistant message created for the current turn is spoken. */
  const turnReply = useCallback((message: ChatMessage | null) => {
    const turn = turnRef.current;
    if (!turn || !message || message.role !== "assistant") return null;
    return message.id === "streaming" || message.createdAt >= turn.startedAt - 1000 ? message : null;
  }, []);

  useEffect(() => {
    const message = turnReply(reply);
    if (message) feed(message.content);
  }, [reply, feed, turnReply]);

  const interrupt = useCallback(() => {
    const turn = turnRef.current;
    if (turn) turn.cancelled = true;
    turnRef.current = null;
    playerRef.current?.stop();
    chunker.current.reset();
    callbacks.current.onInterrupt();
  }, []);

  const runTurn = useCallback(async (text: string) => {
    const turn: Turn = { startedAt: Date.now(), consumed: 0, cancelled: false };
    turnRef.current = turn;
    chunker.current.reset();
    setUserCaption(text);
    setHint(null);
    setPhase("thinking");
    try {
      await callbacks.current.onSend(text);
    } catch {
      // the chat view reports stream errors
    }
    // Let the final message land in state before reading its full text.
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    if (turn.cancelled || turnRef.current !== turn) return;
    const message = turnReply(replyRef.current);
    if (message) feed(message.content);
    const player = playerRef.current;
    for (const piece of chunker.current.flush()) player?.enqueue(piece);
    if (!message?.content.trim()) setHint("这次没有收到回复");
    await player?.idle();
    if (turn.cancelled || turnRef.current !== turn) return;
    turnRef.current = null;
    setPhase("listening");
  }, [feed, setPhase, turnReply]);

  const finishUtterance = useCallback(async (frames: Float32Array[], speechMs: number) => {
    const mic = micRef.current;
    if (!mic) return;
    if (speechMs < MIN_SPEECH_MS) {
      setPhase("listening");
      return;
    }
    setPhase("transcribing");
    let text = "";
    try {
      text = (await api.transcribeAudio(encodeWav(frames, mic.sampleRate))).trim();
    } catch (caught) {
      setHint((caught as Error).message || "语音识别失败");
      setPhase("listening");
      return;
    }
    if (phaseRef.current !== "transcribing") return;
    if (!/[\p{L}\p{N}]/u.test(text)) {
      setHint("没听清，再说一次？");
      setPhase("listening");
      return;
    }
    void runTurn(text);
  }, [runTurn, setPhase]);

  const onFrame = useCallback((samples: Float32Array, level: number) => {
    micLevel.current = mutedRef.current ? 0 : level;
    const phaseNow = phaseRef.current;
    if (mutedRef.current || phaseNow === "starting" || phaseNow === "error" || phaseNow === "transcribing") return;
    const mic = micRef.current;
    if (!mic) return;
    const state = vad.current;
    const duration = (samples.length / mic.sampleRate) * 1000;
    const replying = phaseNow === "thinking" || phaseNow === "speaking";
    // Without headphones the reply leaks back into the mic; stay above that echo.
    const echo = phaseNow === "speaking" ? (playerRef.current?.level() ?? 0) * 0.8 : 0;
    const threshold = replying ? Math.max(0.035, state.noise * 5, echo) : Math.max(0.012, state.noise * 3);

    if (!state.utterance) {
      state.preroll.push(samples);
      if (state.preroll.length > PREROLL_FRAMES) state.preroll.shift();
      if (level > threshold) {
        state.above += duration;
      } else {
        state.above = Math.max(0, state.above - duration);
        state.noise = state.noise * 0.97 + level * 0.03;
      }
      if (state.above >= (replying ? BARGE_IN_MS : START_MS)) {
        if (replying) interrupt();
        state.utterance = [...state.preroll];
        state.speech = state.above;
        state.total = state.above;
        state.silence = 0;
        state.preroll = [];
        state.above = 0;
        setHint(null);
        setPhase("hearing");
      }
      return;
    }

    state.utterance.push(samples);
    state.total += duration;
    if (level > threshold * 0.7) {
      state.speech += duration;
      state.silence = 0;
    } else {
      state.silence += duration;
    }
    if (state.silence >= END_SILENCE_MS || state.total >= MAX_UTTERANCE_MS) {
      const frames = state.utterance;
      const speech = state.speech;
      state.utterance = null;
      state.speech = 0;
      state.total = 0;
      state.silence = 0;
      void finishUtterance(frames, speech);
    }
  }, [finishUtterance, interrupt, setPhase]);

  useEffect(() => {
    let cancelled = false;
    const player = new SpeechPlayer();
    player.onSpeakingChange = (speaking) => {
      if (speaking && phaseRef.current === "thinking") setPhase("speaking");
    };
    player.onError = (message) => setHint(message);
    playerRef.current = player;
    setPhase("starting");
    setError(null);
    MicCapture.open((samples, level) => onFrame(samples, level))
      .then((mic) => {
        if (cancelled) {
          mic.close();
          return;
        }
        micRef.current = mic;
        mic.muted = mutedRef.current;
        setPhase("listening");
      })
      .catch((caught) => {
        if (cancelled) return;
        setError(micErrorMessage(caught));
        setPhase("error");
      });
    return () => {
      cancelled = true;
      micRef.current?.close();
      micRef.current = null;
      player.dispose();
      playerRef.current = null;
      if (turnRef.current) turnRef.current.cancelled = true;
      turnRef.current = null;
    };
    // Reopen only on an explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  // Drive the orb from mic or speaker loudness without re-rendering per frame.
  useEffect(() => {
    let frame = 0;
    let smooth = 0;
    const tick = () => {
      const phaseNow = phaseRef.current;
      const raw = phaseNow === "speaking"
        ? (playerRef.current?.level() ?? 0) * 3.2
        : phaseNow === "listening" || phaseNow === "hearing"
          ? micLevel.current * 9
          : 0;
      smooth += (Math.min(1, raw) - smooth) * 0.25;
      orbRef.current?.style.setProperty("--level", smooth.toFixed(3));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (micRef.current) micRef.current.muted = next;
    if (next) {
      const state = vad.current;
      state.utterance = null;
      state.above = 0;
      if (phaseRef.current === "hearing") setPhase("listening");
    }
  }, [setPhase]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === " " && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        if (phaseRef.current === "thinking" || phaseRef.current === "speaking") {
          interrupt();
          setPhase("listening");
        } else {
          toggleMute();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [interrupt, onClose, setPhase, toggleMute]);

  const active = turnReply(reply);
  const replyCaption = active ? toSpeech(active.content) : "";
  const runningTool = active?.toolCalls?.find((call) => call.status === "running");
  const replying = phase === "thinking" || phase === "speaking";
  const status = muted && !replying ? "麦克风已静音" : phase === "thinking" && runningTool ? `正在${runningTool.label}…` : PHASE_LABELS[phase];

  return (
    <div className="voice-mode" role="dialog" aria-modal="true" aria-label="实时语音对话">
      <header className="voice-mode-head">
        <span className="voice-mode-live"><span />实时对话</span>
        <span className="voice-mode-model">{modelLabel}</span>
      </header>

      <div className="voice-mode-stage">
        <div ref={orbRef} className={`voice-orb is-${phase}${muted ? " is-muted" : ""}`} aria-hidden="true">
          <span className="voice-orb-ring" />
          <span className="voice-orb-ring" />
          <span className="voice-orb-core" />
        </div>
        <div className="voice-mode-status" role="status" aria-live="polite">{status}</div>
        {hint && <div className="voice-mode-hint">{hint}</div>}
        {phase === "error" && (
          <div className="voice-mode-error">
            <p>{error}</p>
            <button type="button" className="btn-secondary" onClick={() => setAttempt((value) => value + 1)}>重试</button>
          </div>
        )}
        <div className="voice-mode-captions">
          {userCaption && <p className="voice-caption-user">{userCaption}</p>}
          {replyCaption && <p className="voice-caption-agent">{replyCaption.length > 220 ? `…${replyCaption.slice(-220)}` : replyCaption}</p>}
        </div>
      </div>

      <footer className="voice-mode-controls">
        <button
          type="button"
          className={`voice-control${muted ? " is-active" : ""}`}
          onClick={toggleMute}
          aria-pressed={muted}
          aria-label={muted ? "取消静音" : "静音麦克风"}
          title={muted ? "取消静音（空格）" : "静音（空格）"}
          disabled={phase === "error" || phase === "starting"}
        >
          {muted ? <MicOff size={20} /> : <Mic size={20} />}
        </button>
        <button
          type="button"
          className="voice-control"
          onClick={() => {
            interrupt();
            setPhase("listening");
          }}
          disabled={!replying}
          aria-label="打断"
          title="打断（空格），也可以直接开口"
        >
          <Hand size={20} />
        </button>
        <button type="button" className="voice-control is-end" onClick={onClose} aria-label="结束语音对话" title="结束（Esc）">
          <PhoneOff size={20} />
        </button>
      </footer>
      <p className="voice-mode-tip">直接说话即可，停顿片刻会自动发送；Yours 说话时开口就能打断。对话会保存在当前会话里。</p>
    </div>
  );
}
