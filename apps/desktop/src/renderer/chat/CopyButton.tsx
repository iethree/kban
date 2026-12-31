import { useEffect, useState } from "react";
import { Check, Copy, TriangleAlert } from "lucide-react";

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("Copied");
    } catch {
      setFeedback("Copy failed");
    }
  };
  const Icon = !feedback ? Copy : feedback === "Copied" ? Check : TriangleAlert;
  return (
    <button type="button" className="chat-action" title={feedback || label} aria-label={feedback || label} onClick={copy}>
      <Icon size={14} />
    </button>
  );
}
