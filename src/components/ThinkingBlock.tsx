import { useEffect, useState } from "react";
import { Brain, ChevronRight } from "lucide-react";

/** A separate, verbatim provider stream. Never interpreted as HTML or instructions. */
export function ThinkingBlock({ text, active, streaming }: { text: string; active: boolean; streaming: boolean }) {
  const [open, setOpen] = useState(streaming);
  useEffect(() => {
    if (!streaming) setOpen(false);
  }, [streaming]);

  return (
    <div className={`thinking-block ${active && streaming ? "is-thinking" : ""}`}>
      <button type="button" className="thinking-block-head" aria-expanded={open}
        onClick={() => setOpen((value) => !value)}>
        <Brain size={14} />
        <span>{active && streaming ? "正在思考" : "思考过程"}</span>
        <ChevronRight size={13} className={open ? "is-open" : ""} />
      </button>
      {open && <pre className="thinking-block-text">{text}</pre>}
    </div>
  );
}
