import type { ConversationView } from "@you-brain/core/http/types.js";
import "./agent-choices.css";

export function ChoiceList({ view, disabled, choose }: { view: ConversationView; disabled: boolean; choose: (index: number) => void }) {
  if (!view.question && !view.choices.length) return null;
  return <div className="agent-choices">
    <strong>{view.question}</strong>
    {view.command && <pre>{view.command}</pre>}
    {view.choices.map(o => <button key={o.index} disabled={disabled || o.disabled}
      aria-pressed={o.checked ?? undefined} onClick={() => choose(o.index)}>
      <span>{o.checked === null ? (/^(Submit|Next)$/.test(o.label) ? "↵" : o.index + 1) : o.checked ? "☑" : "☐"}</span>{o.label}
    </button>)}
  </div>;
}
