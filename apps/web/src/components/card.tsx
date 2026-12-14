import type { ReactNode } from "react";

export function Card({
  children,
  className = "",
  padded = false,
}: {
  children: ReactNode;
  className?: string;
  padded?: boolean;
}) {
  const classes = ["card", padded ? "card-padded" : "", className].filter(Boolean).join(" ");
  return <section className={classes}>{children}</section>;
}

export function CardHead({ title, hint }: { title: string; hint?: string }) {
  return (
    <header className="card-head">
      <h2>{title}</h2>
      {hint ? <p>{hint}</p> : null}
    </header>
  );
}

export function Section({
  id,
  title,
  hint,
  actions,
  children,
}: {
  id?: string;
  title: ReactNode;
  hint?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="section" id={id} tabIndex={id ? -1 : undefined}>
      <header className="section-head">
        <div className="section-title">
          <span>{title}</span>
          {hint ? <span className="section-hint">{hint}</span> : null}
        </div>
        {actions ? <div className="section-actions">{actions}</div> : null}
      </header>
      {children}
    </section>
  );
}
