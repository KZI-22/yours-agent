import { useCallback, useEffect, useRef, useState } from "react";
import { listVoiceCatalog } from "../api";
import type { VoiceCatalog, VoiceKind, VoiceOption, VoicePreset } from "../types";

export function useVoiceCatalog(
  preset: VoicePreset, kind: VoiceKind, apiKey: string, baseUrl: string, allowNoKey: boolean,
) {
  const type = preset?.catalog?.[kind];
  const ready = Boolean(type && (preset.keyless || apiKey || preset.key.fields.some(f => f.key === "apiKey" && f.configured)
    || (preset.custom && allowNoKey)) && (preset.keyless || baseUrl || preset.baseUrl));
  const [catalog, setCatalog] = useState<VoiceCatalog>();
  const [loading, setLoading] = useState(false);
  const current = useRef<AbortController | null>(null);
  const pending = useRef<number | undefined>(undefined);
  const id = preset?.id;
  const refresh = useCallback(async () => {
    if (!ready) return;
    window.clearTimeout(pending.current);
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setLoading(true);
    try {
      const next = await listVoiceCatalog(kind, { preset: id, apiKey: allowNoKey ? undefined : apiKey, baseUrl, allowNoKey }, controller.signal);
      if (!controller.signal.aborted) setCatalog(next);
    } catch (error) {
      if (!controller.signal.aborted) setCatalog({ models: [], voices: [], warning: (error as Error).message });
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [id, kind, apiKey, baseUrl, allowNoKey, ready]);

  // Never probe a user-supplied URL in the background. Explicit refresh works there too.
  const automatic = ready && !preset.custom && !baseUrl;
  useEffect(() => {
    setCatalog(undefined);
    setLoading(false);
    pending.current = automatic ? window.setTimeout(refresh, apiKey ? 700 : 0) : undefined;
    return () => {
      window.clearTimeout(pending.current);
      current.current?.abort();
    };
  }, [automatic, apiKey, refresh]);
  return { type, ready, catalog, loading, refresh };
}

export function voiceChoices(preset: VoicePreset, model: string, live: VoiceOption[] = []) {
  const options = new Map<string, VoiceOption>();
  const builtins = preset.tts?.voices ?? [];
  const available = new Set(live.map(v => v.id));
  for (const voice of [...builtins, ...live]) {
    if (voice.models && !voice.models.some(id => id === model || model.startsWith(`${id}-20`))) continue;
    if (preset.catalog?.tts === "voices" && live.length && !available.has(voice.id)) continue;
    if (!options.has(voice.id)) options.set(voice.id, voice);
  }
  return [...options.values()];
}
