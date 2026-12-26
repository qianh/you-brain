import type { ReactNode } from "react";
import { Icon, type IconName } from "../components/icons.js";
import "./agent-design.css";

// The same family of curves is drawn in the native task header.
export function Signal() {
  return <svg className="ub-signal" aria-hidden="true" viewBox="0 0 242 84" fill="none" stroke="currentColor" strokeLinecap="round">
    {Array.from({ length: 21 }, (_, i) => {
      const t = i / 20;
      return <path key={i} strokeWidth={i % 5 === 0 ? 1.2 : .8} opacity={.2 + .58 * t}
        d={["M 1", 47 - 10 * t, "C 48", 47 - 10 * t, 53 + 16 * t, 1 + 76 * t, 91 + 18 * t, 41 + 12 * t,
          "S", 151 + 16 * t, 107 - 140 * t, 188 + 10 * t, 54 - 22 * t, "Q 218", 38 + 9 * t, 241, 42 - 3 * t].join(" ")}/>;
    })}
  </svg>;
}

export function SettingTitle({ icon, info, active, children }: {
  icon: IconName; info?: ReactNode; active?: boolean | undefined; children: ReactNode;
}) {
  return <summary className="ms-option" data-active={active}>
    <Icon name={icon} size={17}/><span>{children}</span><small>{info}</small><Icon name="chevron-right" size={14}/>
  </summary>;
}

export function TaskProgress({ current, total, label }: { current: number; total: number; label: string }) {
  if (!total) return null;
  const completed = Math.min(total, Math.max(0, current));
  return <div role="progressbar" className="ms-phases" aria-label={label}
    aria-valuemin={0} aria-valuemax={total} aria-valuenow={completed}>
    {Array.from({ length: total }, (_, n) => <i key={n} data-complete={n < completed} data-current={n === completed}/>)}
  </div>;
}
