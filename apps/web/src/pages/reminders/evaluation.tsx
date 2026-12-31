import { useEffect, useState } from "react";
import type { PortraitEvalScoresView, ReminderDetailResponse, ReminderView } from "@you-brain/core/http/types.js";
import type { MessageKey } from "../../i18n/messages.js";
import { Button } from "../../components/button.js";
import { Icon } from "../../components/icons.js";
import "./evaluation.css";

export function evaluationTrend(text: string) {
  const match = /(?:保真|仿真)评测得分从 (\d+)\/(\d+) 降到 (\d+)\/(\d+)/u.exec(text);
  if (!match) return null;
  const [before, total, now, count] = match.slice(1).map(Number) as [number, number, number, number];
  return { before, total, now, count, delta: total === count && before > now ? before - now : null };
}

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;
function gap(scores: PortraitEvalScoresView, t: Translate) {
  const n = scores.twin - Math.max(scores.blank, scores.generic);
  return t(n > 0 ? "evalMore" : n < 0 ? "evalLess" : "evalEven", { n: Math.abs(n) });
}

export function EvaluationCard({ reminder, loadDetail, t, locked, dismiss }: {
  reminder: ReminderView;
  loadDetail: (id: string) => Promise<ReminderDetailResponse>;
  t: Translate;
  locked: boolean;
  dismiss: () => void;
}) {
  const [result, setResult] = useState<ReminderDetailResponse>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [section, setSection] = useState<"compare" | "wrong" | null>(null);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void loadDetail(reminder.reminderId).then(data => { if (active) setResult(data); },
      () => { if (active) { setResult(undefined); setFailed(true); } });
    return () => { active = false; };
  }, [reminder.reminderId, loadDetail, retry]);
  const report = result?.evaluation;
  const trend = evaluationTrend(reminder.text);
  const current = report?.current ?? (trend && { twin: trend.now, total: trend.count });
  const wrong = report?.probes.filter(probe => !probe.twin && !probe.dropped) ?? [];
  const rows = [["twin", "evalTwin"], ["blank", "evalBlank"], ["generic", "evalGeneric"]] as const;
  const summary = reminder.text.split("。答错的题")[0]!.replace(/^(?:保真|仿真)评测得分从 \d+\/\d+ 降到 \d+\/\d+[；。]?/u, "");
  return <article className="eval-card">
    <header><strong>{t("evalTitle")}</strong><time>{report?.day ?? reminder.reminderId.replace(/^portrait-eval-/u, "")}</time></header>
    {current && <div className="eval-score">
      <span><b>{current.twin}</b> / {current.total}　{t("evalTwin")}</span>
      {trend?.delta && trend.now === current.twin && trend.count === current.total
        ? <strong>{t("evalDrop", { n: trend.delta })}</strong> : null}
    </div>}
    {(trend || report?.heldOut) && <div className="eval-sub">
      {trend && <span>{t("evalLast")} {trend.before} / {trend.total}</span>}
      {report?.heldOut && <span>{t("evalHeld")} {report.heldOut.twin} / {report.heldOut.total}</span>}
    </div>}
    {report && <>
      <div className="eval-tabs">
        {(["compare", "wrong"] as const).map(key => <button key={key} type="button" aria-expanded={section === key}
          onClick={() => setSection(section === key ? null : key)}>
          {key === "compare" ? t("evalCompare") : t("evalWrong", { n: wrong.length })}
          <Icon name={section === key ? "chevron-up" : "chevron-down"} size={14}/>
        </button>)}
      </div>
      {section === "compare" && <>
        <table><thead><tr><th>{t("evalCorrect")}</th><th>{t("evalAll")} · {report.current.total}</th>
          {report.heldOut && <th>{t("evalHeld")} · {report.heldOut.total}</th>}</tr></thead>
          <tbody>{rows.map(([key, label]) => <tr key={key}><th scope="row">{t(label)}</th>
            {[report.current, report.heldOut].map((s, i) => s &&
              <td key={i}><meter min={0} max={s.total || 1} value={s[key]} aria-label={t(label)} />{s[key]}</td>)}
          </tr>)}</tbody>
        </table>
        <div>{t("evalBaseline")} · {t("evalAll")} {gap(report.current, t)}{report.heldOut && <>，{t("evalHeld")} {gap(report.heldOut, t)}</>}</div>
      </>}
      {section === "wrong" && (wrong.length === 0 ? t("probeEvalNoneWrong") : wrong.map((p, index) =>
        <details key={p.id} open={index === 0}>
          <summary>{p.id} · {t(p.layer === "coding" ? "evalCode" : "evalPersona")}　{p.day}</summary>
          <p>{p.situation}</p><p><b>{t("evalExpect")}</b> {p.expect}</p>
          <p><b>{t("probeEvalAnswer")}</b> {p.answer || "—"}</p>
          {p.fix && <p><b>{t(p.fix.verdict === "drop" ? "probeEvalFixDrop" : "probeEvalFix")}</b>
            {p.fix.text} {p.fix.reason} {p.fix.proposalId && t("probeEvalProposal", { id: p.fix.proposalId })}
            {p.fix.adopted && t("probeEvalAdoptedOn", { day: p.fix.adopted })}</p>}
        </details>))}
    </>}
    {!result && !failed && <span role="status">{t("digestDetailLoading")}</span>}
    {failed && <button onClick={() => setRetry(n => n + 1)}>{t("actionFailed")} · {t("retry")}</button>}
    {report ? summary && <details><summary>{t("evalNotes")}</summary><p>{summary}</p></details>
      : (!trend || failed || result) && <p>{reminder.text}</p>}
    {!report && result?.detail && <details><summary>{t("reminderDetail")}</summary><p>{result.detail}</p></details>}
    <footer><Button size="sm" disabled={locked} variant="ghost" onClick={dismiss}>{t("popupMarkRead")}</Button></footer>
  </article>;
}
