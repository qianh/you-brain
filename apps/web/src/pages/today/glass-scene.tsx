import { useEffect, useMemo, useRef, type ReactNode } from "react";

import { mountGlass, type GlassKind } from "./glass.js";
import { sessionActivity, type TimedSession } from "./model.js";
import "../../styles/pages/today-glass.css";

const images = {
  water: new URL("../../assets/raked-sand.webp", import.meta.url).href,
  rain: new URL("../../assets/winter-dawn.webp", import.meta.url).href,
};

export function GlassScene({ kind, children }: { kind: GlassKind; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) return mountGlass(ref.current, kind);
  }, [kind]);

  return (
    <div ref={ref} className={`glass-scene glass-${kind}`}>
      <img className="glass-photo" src={images[kind]} alt="" draggable="false" />
      <div className="glass-pane">
        <canvas aria-hidden="true" />
        {children}
      </div>
    </div>
  );
}

export function SessionActivity({
  sessions, date, timeZone,
}: {
  sessions: readonly TimedSession[];
  date: string;
  timeZone: string;
}) {
  const points = useMemo(() => sessionActivity(sessions, date, timeZone), [sessions, date, timeZone]);
  const last = points.at(-1);
  let path = "M0,30";
  for (const { hour, fraction } of points) {
    const x = hour * 10;
    const y = 30 - fraction * 26;
    path += ` C${x - 5},${30 - (points[hour - 2]?.fraction ?? 0) * 26} ${x - 5},${y} ${x},${y}`;
  }
  return (
    <div className="session-activity" aria-hidden="true">
      <svg viewBox="0 0 240 34" preserveAspectRatio="none">
        <path d="M0,30 H240 M60,4 V30 M120,4 V30 M180,4 V30" stroke="currentColor" opacity=".23" />
        {last ? (
          <>
            <path d={`${path} V30 Z`} fill="currentColor" opacity=".16" />
            <path d={path} fill="none" stroke="currentColor" strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
            <circle cx={last.hour * 10} cy="4" r="3" fill="currentColor" />
          </>
        ) : null}
      </svg>
      <div><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
    </div>
  );
}
