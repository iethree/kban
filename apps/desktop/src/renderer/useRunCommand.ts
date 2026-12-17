import { useEffect, useRef, useState } from "react";
import { kban } from "./bridge";
import type { Command } from "./commands";

/** The Commands pane and the palette both send saved prompts to the project's supervisor. */
export function useRunCommand(onSent: (sessionId: string, name: string) => void) {
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  // The project may have changed before the supervisor replied.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const run = async (projectId: string, { name, prompt }: Command) => {
    setSending(true);
    setError("");
    try {
      const result = await kban.invoke("supervisor:command", projectId, prompt);
      if (!mounted.current) return;
      if (!result.ok) setError(result.error);
      else if (result.state.sessionId) onSent(result.state.sessionId, name);
    } catch (err) {
      setError(String(err));
    } finally {
      setSending(false);
    }
  };

  return { run, sending, error, setError };
}
