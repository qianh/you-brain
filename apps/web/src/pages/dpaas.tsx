import { useCallback, useEffect, useRef, useState } from "react";
import type { DpaasAction, DpaasProject, Environment, Release, ReleaseBoard } from "@you-brain/core/dpaas/types.js";
import { Banner } from "../components/banner.js";
import { Button } from "../components/button.js";
import { Dialog } from "../components/dialog.js";
import { Icon } from "../components/icons.js";
import { Input } from "../components/input.js";
import { Page, PageHeader } from "../components/page.js";
import { Select } from "../components/select.js";
import { Spinner } from "../components/spinner.js";
import { useDaemon } from "../daemon-context.js";
import type { MessageKey } from "../i18n/messages.js";
import { usePageActive } from "../page-active.js";
import { DpaasPhones } from "./dpaas-phones.js";
import "./dpaas.css";

const connectionHints = { missing: "dpaasNotReady", setup: "dpaasSetup", permissions: "dpaasPermissions", login: "dpaasLoginHint" } as const;
const environments = { gray: "dpaasEnvGray", prod_advance: "dpaasEnvPre", prod: "dpaasEnvProd" } as const;
const phases = {
  checking: "dpaasChecking", building: "dpaasBuilding", packaged: "dpaasPackaged", creating: "dpaasCreating",
  created: "dpaasCreated", approval: "dpaasApproval", ready: "dpaasReady", publishing: "dpaasPublishing",
  online: "dpaasOnline", confirmed: "dpaasConfirmed", cancelled: "dpaasCancelled", failed: "dpaasFailed", uncertain: "dpaasUncertain",
} as const satisfies Record<Release["phase"], MessageKey>;
const modes = { package: "dpaasBuild", apply: "dpaasApply", publish: "dpaasPublish" } as const;
const actions = {
  apply: "dpaasApplyImage", publish: "dpaasPublishImage", refresh: "dpaasRefresh", start: "dpaasStart",
  attach: "dpaasAttach", confirm: "dpaasConfirm", promote: "dpaasPromote", cancel: "dpaasCancel",
} as const;
type Follow = Exclude<DpaasAction["action"], "build" | "attach">;
type Build = Extract<DpaasAction, { action: "build" }>;
type Review = { cmd: DpaasAction; target: Release | Build };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function scope(cmd: DpaasAction, env: Environment): MessageKey {
  const action = cmd.action === "build" ? cmd.mode : cmd.action;
  if (action === "package") return "dpaasScopeBuild";
  if (action === "apply") return "dpaasScopeApply";
  if (action === "cancel") return "dpaasCancelHint";
  if (action === "promote") return "dpaasPromoteHint";
  if (action === "confirm") return "dpaasConfirmHint";
  return env === "prod_advance" ? "dpaasScopePre" : "dpaasScopePublish";
}

export function releaseActions(r: Release): Follow[] {
  if (r.busy) return [];
  if (r.pending) return r.pid || (r.pending === "build" && r.taskId) ? ["refresh"] : [];
  if (r.phase === "packaged" && r.image && !r.pid) return ["apply", "publish"];
  if (!r.pid) return [];
  if (r.phase === "ready") return ["refresh", "start"];
  if (r.phase === "online") return r.env === "prod_advance" ? ["refresh", "cancel", "promote"] : ["refresh", "confirm"];
  return ["refresh"];
}

function ReviewDialog({ review: { target, cmd }, onClose, onSubmit, saving }: {
  review: Review; onClose(): void; onSubmit(): void; saving: boolean;
}) {
  const { t } = useDaemon();
  return <Dialog open title={t("dpaasReview")} initialFocus="cancel" onClose={onClose}
    footer={<>
      <Button data-cancel variant="ghost" disabled={saving} onClick={onClose}>{t("cancel")}</Button>
      <Button variant={cmd.action === "cancel" ? "danger" : "primary"} loading={saving} onClick={onSubmit}>
        {t(cmd.action === "build" ? modes[cmd.mode] : actions[cmd.action])}
      </Button>
    </>}>
    <dl className="dpaas-review">
      <dt>{t("dpaasTarget")}</dt><dd><strong>{t(environments[target.env])}</strong></dd>
      <dt>{t("dpaasProject")}</dt><dd>{target.app}</dd>
      <dt>Git</dt><dd>{target.git}</dd>
      <dt>{t("dpaasPlatform")}</dt><dd>{target.prod}</dd>
      <dt>{t("dpaasDestination")}</dt><dd>{target.platform}</dd>
      <dt>{t("dpaasBranch")}</dt><dd>{target.branch}</dd>
      <dt>{t("dpaasSelected")}</dt><dd><code>{target.sha}</code></dd>
      <dt>{t("dpaasName")}</dt><dd>{target.name}</dd>
      {"image" in target && target.image && <><dt>{t("dpaasImage")}</dt><dd>{target.image}</dd></>}
      {"pid" in target && target.pid && <><dt>{t("dpaasTicket")}</dt><dd>{target.pid}</dd></>}
    </dl>
    {cmd.action === "build" && <Banner tone="info">{t("dpaasBranchHint")}</Banner>}
    {"verified" in target && !target.verified && (cmd.action === "apply" || cmd.action === "publish") &&
      <Banner tone="warn">{t("dpaasUnverified")}</Banner>}
    <Banner tone={target.env === "prod" || cmd.action === "promote" ? "warn" : "info"}>{t(scope(cmd, target.env))}</Banner>
  </Dialog>;
}

function AttachTicket({ item, send, disabled }: { item: Release; send(cmd: DpaasAction): void; disabled: boolean }) {
  const { t } = useDaemon();
  const [ticket, setTicket] = useState("");
  if (item.busy || !(item.pending === "create" && !item.pid || item.pending === "promote" && !item.prePid)) return null;
  return <div className="dpaas-attach">
    <Input label={t("dpaasAttach")} placeholder={t("dpaasPidHint")} value={ticket} maxLength={100} onChange={e => setTicket(e.target.value.trim())} />
    <Button disabled={disabled || !ticket} onClick={() => send({
      action: "attach", id: item.id, pid: item.pid, revision: item.revision, ticket,
    })}>{t("dpaasAttach")}</Button>
  </div>;
}

export default function DpaasPage() {
  const { client, t, language } = useDaemon();
  const active = usePageActive();
  const [phones, setPhones] = useState(false);
  const [board, setBoard] = useState<ReleaseBoard>();
  const [error, setError] = useState("");
  const [targetError, setTargetError] = useState("");
  const [env, setEnv] = useState<Environment | "">("");
  const [apps, setApps] = useState<string[]>([]);
  const [app, setApp] = useState("");
  const [project, setProject] = useState<DpaasProject>();
  const [branch, setBranch] = useState("");
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [review, setReview] = useState<Review>();
  const [refresh, setRefresh] = useState(0);
  const seq = useRef(0);
  const sending = useRef(false);
  const unacknowledged = useRef<Build | null>(null);
  const load = useCallback(async () => {
    if (sending.current) return;
    const key = ++seq.current;
    try {
      const next = await client.dpaasBoard();
      if (key === seq.current) { setBoard(next); setError(""); }
    } catch (e) { if (key === seq.current) setError(message(e)); }
  }, [client]);
  const ready = board?.connection === "ready";
  const working = board?.releases.some(r => r.busy);
  useEffect(() => {
    if (!active) { setReview(undefined); return; }
    void load();
    if (!working) return;
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 2500);
    return () => clearInterval(timer);
  }, [load, active, working, refresh]);

  useEffect(() => {
    if (!env || !ready) { setLoading(false); return; }
    let live = true;
    setLoading(true);
    setTargetError("");
    const query = app ? client.dpaasProject(env, app).then(data => {
      if (live && data.app === app && data.env === env) setProject(data);
    }) : client.dpaasProjects(env).then(data => { if (live) setApps(data); });
    void query.catch(e => { if (live) setTargetError(message(e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [env, app, client, ready, refresh]);

  function selectApp(value: string) {
    setApp(value);
    setProject(undefined);
    setBranch("");
    setName(value ? value.slice(0, 85) + "-" + new Date().toISOString().slice(0, 19).replace(/\D/g, "") : "");
  }
  function reload() {
    setProject(undefined);
    setBranch("");
    if (!app) setApps([]);
    setRefresh(i => i + 1);
  }

  async function login() {
    if (sending.current) return;
    sending.current = true;
    seq.current++;
    setSaving(true);
    setError("");
    try {
      setBoard(await client.dpaasLogin());
      setEnv(""); setApps([]); selectApp(""); setTargetError("");
    } catch (e) { setError(message(e)); }
    finally { sending.current = false; setSaving(false); }
  }

  async function send(cmd: DpaasAction) {
    if (sending.current) return;
    sending.current = true;
    seq.current++;
    setSaving(true);
    setError("");
    try {
      if (cmd.action === "build") unacknowledged.current = cmd;
      const next = await client.dpaasAction(cmd);
      setBoard(next);
      if (cmd.action === "build") { setBranch(""); unacknowledged.current = null; }
    } catch (e) {
      const text = (e as { status?: number }).status ? message(e) : t("dpaasSendError");
      const next = await client.dpaasBoard().catch(() => null);
      if (next) setBoard(next);
      if (cmd.action === "build" && next?.releases.some(r => r.id === cmd.id)) {
        setBranch("");
        unacknowledged.current = null;
        setError("");
      } else setError(text);
    } finally {
      sending.current = false;
      setSaving(false);
      setReview(undefined);
    }
  }
  const version = project?.branches.find(b => b.branch === branch);
  const validName = /^[\p{L}\p{N}_][\p{L}\p{N} ._/-]*$/u.test(name.trim());
  const canSubmit = ready && !!version && validName && !loading && !saving &&
    !board.releases.some(r => r.app === app && r.busy);
  function prepare(mode: Release["mode"]) {
    if (!project || !version || !canSubmit) return;
    const cmd: Build = { action: "build", mode, id: crypto.randomUUID(), name: name.trim(), app: project.app,
      env: project.env, git: project.git, prod: project.prod, platform: project.platform, ...version };
    const previous = unacknowledged.current;
    if (previous && JSON.stringify({ ...cmd, id: previous.id }) === JSON.stringify(previous)) cmd.id = previous.id;
    setReview({ cmd, target: cmd });
  }
  function follow(r: Release, action: Follow) {
    const cmd = { action, id: r.id, revision: r.revision, pid: r.pid };
    if (action === "refresh") void send(cmd);
    else setReview({ cmd, target: r });
  }

  return <Page>
    <section className="dpaas-page">
      <PageHeader title={t("navDpaas")} description={t("dpaasIntro")}
        actions={<><Button size="sm" variant="secondary" onClick={() => setPhones(true)}>{t("dpaasPhones")}</Button><Button size="sm" icon={<Icon name="refresh" />} onClick={reload} disabled={saving || loading}>{t("reload")}</Button></>} />
      {phones && active && <DpaasPhones close={() => setPhones(false)} />}
      {error && <Banner tone="danger">{error}</Banner>}
      {board && board.connection !== "ready" && <Banner tone="warn" action={board.connection === "login" &&
        <Button size="sm" loading={saving} onClick={() => void login()}>{t("dpaasLogin")}</Button>}>
        {t(connectionHints[board.connection])}
      </Banner>}
      <div className="dpaas-columns">
        <section className="dpaas-form">
          <h2>{t("dpaasForm")}</h2>
          <fieldset disabled={!ready || saving}>
            <legend>{t("dpaasTarget")}</legend>
            <div className="dpaas-env">
              {(Object.keys(environments) as Environment[]).map(value =>
                <button key={value} type="button" aria-pressed={value === env} onClick={() => {
                  if (env === value) return;
                  setEnv(value); setApps([]); selectApp("");
                }}>{t(environments[value])}</button>)}
            </div>
          </fieldset>
          <div className="dpaas-field">
            <span>{t("dpaasProject")}</span>
            <Select label={t("dpaasProject")} searchable disabled={!ready || !env || saving || !apps.length}
              value={app} onChange={value => { if (value !== app) selectApp(value); }} placeholder={!env ? t("dpaasChooseEnv") : loading && !app ? t("dpaasLoading")
                : !apps.length && !targetError ? t("dpaasNoProject") : t("dpaasSelectProject")}
              options={apps.map(value => ({ value, label: value }))} />
          </div>
          <div className="dpaas-field">
            <span>{t("dpaasBranch")}</span>
            <Select label={t("dpaasBranch")} searchable disabled={!ready || !project || saving}
              value={branch} onChange={setBranch} placeholder={loading && app ? t("dpaasLoading") : t("dpaasSelectBranch")}
              options={project?.branches.map(b => ({ value: b.branch, label: b.branch })) ?? []} />
          </div>
          {targetError && <Banner tone="danger">{targetError}</Banner>}
          {project && <div className="dpaas-repo">
            <span>{project.git}</span>
            <code>{project.platform}{version && " · " + version.sha.slice(0, 12)}</code>
          </div>}
          <div className="dpaas-field">
            <span>{t("dpaasName")}</span>
            <Input label={t("dpaasName")} disabled={!app || saving} {...(name && !validName ? { error: t("dpaasInvalidName") } : {})} value={name} maxLength={100}
              onChange={e => setName(e.target.value)} placeholder={t("dpaasNameHint")} />
          </div>
          <div className="dpaas-buttons">
            {(Object.keys(modes) as Release["mode"][]).map(mode => <Button key={mode} disabled={!canSubmit}
              variant={mode === "publish" ? "primary" : "secondary"} onClick={() => prepare(mode)}>{t(modes[mode])}</Button>)}
          </div>
        </section>
        <section className="dpaas-history">
          <h2>{t("dpaasHistory")}{working && <Spinner />}</h2>
          {!board && !error && <Spinner />}
          {board?.releases.length === 0 && <div className="dpaas-empty">
            <Icon name="inbox" size={32} /><strong>{t("dpaasEmpty")}</strong><span>{t("dpaasEmptyHint")}</span>
          </div>}
          {board?.releases.map(r => <article key={r.id} className="dpaas-row">
            <header><strong>{r.app}</strong><span>{t(environments[r.env])}</span>
              <span data-phase={r.phase} role="status">{r.busy && <Spinner />}{t(
                r.phase === "online" && r.env === "prod_advance" ? "dpaasPreOnline" :
                  phases[r.phase])}</span></header>
            <p>{r.name} · <time dateTime={r.createdAt}>{new Date(r.createdAt).toLocaleString(language === "en" ? "en" : "zh-CN")}</time></p>
            <code title={r.sha}>{r.branch} · {t("dpaasSelected")} {r.sha.slice(0, 12)}</code>
            {r.taskId && <p>{t("dpaasTaskId")} <code>{r.taskId}</code></p>}
            {r.image && !r.verified && <p>{t("dpaasBranchBuild")}</p>}
            {r.image && <p>{t("dpaasImage")} <code>{r.image}</code></p>}
            {r.pid && <p>{r.prePid && <>{t("dpaasPreTicket")} <code>{r.prePid}</code> → </>}{t("dpaasTicket")} <code>{r.pid}</code></p>}
            {r.error && <Banner tone="warn">{r.error}</Banner>}
            <AttachTicket item={r} send={send} disabled={!ready || saving} />
            {!r.busy && <div className="dpaas-buttons">
              {releaseActions(r).map(action => <Button size="sm" key={action} disabled={!ready || saving}
                variant={action === "refresh" || action === "cancel" ? "ghost" : "secondary"}
                onClick={() => follow(r, action)}>{t(action === "refresh" && r.pending === "build" ? "dpaasRefreshBuild" : actions[action])}</Button>)}
            </div>}
          </article>)}
        </section>
      </div>
    </section>
    {review && active && <ReviewDialog review={review} saving={saving} onClose={() => { if (!saving) setReview(undefined); }}
      onSubmit={() => void send(review.cmd)} />}
  </Page>;
}
