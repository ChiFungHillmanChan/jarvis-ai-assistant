import { useCallback, useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { VoiceState } from "../lib/types";
import { getVoiceState, startListening, stopListening } from "../lib/commands";
import { sameVoiceState, voiceErrorReporter } from "../lib/always-listening";

export function useVoiceState() {
  const [state, setState] = useState<VoiceState>("Idle");
  const [lastResponse, setLastResponse] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Sets the error and clears it a moment after its last report.
  const report = useMemo(() => voiceErrorReporter(setError), []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let unlistenError: (() => void) | undefined;
    let mounted = true;

    async function subscribe() {
      try {
        const initialState = await getVoiceState();
        if (mounted) {
          setState(initialState);
        }

        unlisten = await listen<VoiceState>("voice-state", (event) => {
          if (mounted) {
            setState(previous => sameVoiceState(previous, event.payload) ? previous : event.payload);
          }
        });
        // A recording that reaches its time limit is ended by the backend. No
        // press waits for that result, so its failure arrives as this event.
        unlistenError = await listen<{ error: string }>("voice-error", (event) => {
          if (mounted) {
            report(event.payload.error);
          }
        });
      } catch (e) {
        if (mounted) {
          report(String(e));
        }
      }
    }

    subscribe();

    return () => {
      mounted = false;
      unlisten?.();
      unlistenError?.();
    };
  }, [report]);

  const startVoice = useCallback(async () => {
    try {
      await startListening();
    } catch (e) {
      report(String(e));
    }
  }, [report]);

  const stopVoice = useCallback(async () => {
    try {
      const response = await stopListening();
      setLastResponse(response);
    } catch (e) {
      report(String(e));
    }
  }, [report]);

  return { state, lastResponse, error, startVoice, stopVoice };
}
