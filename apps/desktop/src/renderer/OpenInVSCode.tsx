import { useEffect, useState } from "react";
import { SquareCode } from "lucide-react";
import { kban } from "./bridge";

/** A title-bar button that opens the project's repository in VS Code. */
export function OpenInVSCode({ projectId }: { projectId: string }) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(null), 6000);
    return () => clearTimeout(timer);
  }, [error]);
  useEffect(() => setError(null), [projectId]);

  const open = async () => {
    setError(null);
    const result = await kban.invoke("app:openInVSCode", projectId);
    if (!result.ok) setError(result.error);
  };
  return (
    <>
      {error && (
        <span className="desk-open-editor-error" role="alert">
          {error}
        </span>
      )}
      <button type="button" className="btn btn-sm btn-ghost" onClick={() => void open()} title="Open in VS Code" aria-label="Open in VS Code">
        <SquareCode size={14} />
      </button>
    </>
  );
}
