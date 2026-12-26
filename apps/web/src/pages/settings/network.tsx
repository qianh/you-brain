import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  ProxyConnectionView,
  ProxyGroupView,
  ProxyMode,
  ProxyOverviewResponse,
  ProxyRuleKind,
  ProxyRuleOutbound,
  ProxyStatusResponse,
} from "@you-brain/core/http/types.js";

import { Button, IconButton } from "../../components/button.js";
import { ConfirmDialog, Dialog } from "../../components/dialog.js";
import { Icon, type IconName } from "../../components/icons.js";
import { Input, SearchField } from "../../components/input.js";
import { Spinner } from "../../components/spinner.js";
import { useToast, type ToastOptions } from "../../components/toast.js";
import { useDaemon } from "../../daemon-context.js";
import "../../styles/pages/network.css";

const tabs = [
  { id: "nodes", label: "代理节点", icon: "server" },
  { id: "subs", label: "订阅管理", icon: "link" },
  { id: "rules", label: "分流规则", icon: "sliders" },
  { id: "connections", label: "实时连接", icon: "activity" },
] as const;
type Tab = typeof tabs[number]["id"];
const modes = { off: "关闭", system: "系统代理", tun: "TUN 透明代理" } as const;
const kinds = { ip_cidr: "IP CIDR", domain: "完整域名", domain_suffix: "域名后缀", domain_keyword: "域名关键词" };
const policies = { direct: "直连", proxy: "代理", reject: "拒绝" };
const editors = { subscription: "添加订阅", manual: "添加手动节点", rule: "添加规则" };
type Editor = keyof typeof editors;
type Delays = Record<string, number | null | undefined>;
type NodeView = { query: string; groupName: string; sort: "default" | "asc" | "desc" };
type Confirmation = {
  title: string;
  description: string;
  label: string;
  danger?: boolean;
  action: () => void;
};
type Controls = {
  busy: string | null;
  push: (options: ToastOptions) => void;
  confirm: (request: Confirmation) => void;
  run: (key: string, action: () => Promise<ProxyOverviewResponse | ProxyStatusResponse | { ok: true } | void>, message?: string) => Promise<boolean>;
};

const restartNotice = "代理会重新加载配置，连接可能短暂中断。";
const owned = (status: ProxyStatusResponse) => status.engine === "u-brain-helper" || status.engine === "u-brain";
const time = (at: number) => new Date(at).toLocaleTimeString("zh-CN", { hour12: false });
const isAuto = (group: ProxyGroupView) => /^url-?test$/i.test(group.type);

export function NetworkSection() {
  const { client } = useDaemon();
  const toast = useToast();
  const lastToast = useRef<number | null>(null);
  const [overview, setOverview] = useState<ProxyOverviewResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("nodes");
  const [confirmation, confirm] = useState<Confirmation | null>(null);
  const [editor, edit] = useState<Editor | null>(null);
  const [tested, setTested] = useState<Delays>({});
  const [view, setView] = useState<NodeView>({ query: "", groupName: "", sort: "default" });
  const request = useRef(0);
  const locked = useRef(false);

  // Repeated tests and switches should not stack messages over the next control.
  function dismissNotice() {
    if (lastToast.current !== null) toast.dismiss(lastToast.current);
    lastToast.current = null;
  }
  function push(options: ToastOptions) {
    dismissNotice();
    lastToast.current = toast.push(options);
  }

  // An older poll must never undo a user action or a more recent refresh.
  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const next = await client.proxyOverview();
      if (id !== request.current) return;
      setOverview(next);
      // Let fresh controller samples replace local results, including failed probes.
      setTested((previous) => {
        if (!Object.keys(previous).length) return previous;
        const remaining: Delays = {};
        for (const group of next.groups) {
          for (const name of group.all) {
            if (previous[name] !== undefined && group.delays[name] == null) remaining[name] = previous[name];
          }
        }
        return remaining;
      });
      setFailed(false);
    } catch {
      if (id === request.current) setFailed(true);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
    return () => { request.current++; };
  }, [refresh]);

  useEffect(() => {
    if (overview?.status.engine !== "u-brain-helper") return;
    const update = () => { if (!document.hidden && !locked.current) void refresh(); };
    const timer = setInterval(update, 15_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [overview?.status.engine, refresh]);

  const run: Controls["run"] = async (key, action, message) => {
    if (locked.current) return false;
    locked.current = true;
    request.current++;
    setBusy(key);
    const mutatesConfig = !key.startsWith("test:") && !key.startsWith("close:");
    try {
      const result = await action();
      if (mutatesConfig) {
        if (!key.startsWith("select:")) setTested({});
        if (result && "groups" in result) {
          setOverview(result);
          setFailed(false);
        } else {
          await refresh();
        }
      }
      if (message) push({ message, tone: "success" });
      return true;
    } catch (err) {
      push({ message: err instanceof Error ? err.message : "操作失败，请重试", tone: "danger" });
      if (mutatesConfig) await refresh();
      return false;
    } finally {
      setBusy(null);
      confirm(null);
      locked.current = false;
    }
  };
  const controls: Controls = {
    busy, run, push,
    confirm: (request) => { dismissNotice(); confirm(request); },
  };
  const retry = (
    <div className="net-notice" role="alert">
      <Icon name="alert-circle" />{overview ? "刷新失败，正在显示上次读取的状态" : "无法读取网络状态"}
      <Button size="sm" onClick={() => void refresh()}>重试</Button>
    </div>
  );
  if (!overview) return failed ? retry : <div className="net-empty" role="status"><Spinner />正在读取网络状态…</div>;

  const delays: Delays = {};
  for (const group of overview.groups) {
    for (const [name, delay] of Object.entries(group.delays)) {
      if (delay !== null) delays[name] = delay;
    }
  }
  Object.assign(delays, tested);

  return (
    <div className="net-page">
      {failed && retry}
      <Engine overview={overview} controls={controls} delays={delays} />
      <div className="net-tabs" role="tablist" aria-label="网络管理">
        {tabs.map(({ id, label, icon }, index) => (
          <button type="button" role="tab" key={id} id={`net-tab-${id}`} aria-selected={tab === id}
            aria-controls="net-panel" tabIndex={tab === id ? 0 : -1}
            onClick={() => setTab(id)}
            onKeyDown={(event) => {
              const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
              if (next === undefined) return;
              event.preventDefault();
              const target = tabs[(next + tabs.length) % tabs.length]!;
              setTab(target.id);
              document.getElementById(`net-tab-${target.id}`)?.focus();
            }}>
            <Icon name={icon} size={16} />{label}
          </button>
        ))}
      </div>
      <div className="net-panel" key={tab} id="net-panel" role="tabpanel" aria-labelledby={`net-tab-${tab}`}>
        {tab === "nodes" && <Nodes overview={overview} controls={controls} delays={delays} view={view} setView={setView}
          onTest={(samples) => setTested((prev) => ({ ...prev, ...samples }))}
          onManage={() => setTab("subs")} onRefresh={refresh} />}
        {(tab === "subs" || tab === "rules") && <Library tab={tab} overview={overview} controls={controls}
          edit={(kind) => { dismissNotice(); edit(kind); }} />}
        {tab === "connections" && <Connections controls={controls} running={overview.status.running} />}
      </div>
      {editor && <EditorDialog editor={editor} controls={controls} running={owned(overview.status)} close={() => edit(null)} />}
      {confirmation && (
        <ConfirmDialog open title={confirmation.title} description={confirmation.description}
          onClose={() => { if (!busy) confirm(null); }} onConfirm={confirmation.action}
          confirmLabel={confirmation.label} cancelLabel="取消" loading={!!busy} tone={confirmation.danger ? "danger" : "primary"} />
      )}
    </div>
  );
}

function NetworkArt() {
  return (
    <svg className="net-wave" viewBox="0 0 480 116" fill="none" preserveAspectRatio="none" aria-hidden="true">
      {Array.from({ length: 16 }, (_, i) => (
        <path key={i} d={`M0 ${74 + i * 3} C120 ${124 - i * 6} 153 ${-48 + i * 10} 244 ${55 + i * 2} S370 ${55 - i * 5} 480 ${34 + i * 4}`}
          stroke="currentColor" strokeWidth=".85" />
      ))}
    </svg>
  );
}

function Engine({ overview, controls, delays }: { overview: ProxyOverviewResponse; controls: Controls; delays: Delays }) {
  const { client } = useDaemon();
  const [details, setDetails] = useState(false);
  const { status, groups } = overview;
  const { externalSfmConnected: sfm, activeNode, helperInstalled } = status;
  const { busy, confirm, run, push } = controls;
  const local = owned(status);
  const health = status.engine === "u-brain-helper" && !sfm ? status.health : undefined;
  const checks = [["直连", health?.direct], ["代理出口", health?.nodeOk], ["Google", health?.google], ["X", health?.x]] as const;
  const degraded = checks.some(([, ok]) => ok === false);
  const current = sfm ? null : local ? status.mode : status.running ? null : "off";
  const auto = groups.find((group) => group.name === activeNode && isAuto(group));
  const exit = auto?.now || activeNode;
  const delay = exit ? delays[exit] : undefined;
  const switching = busy?.startsWith("mode:");
  const headline = switching ? "正在切换代理…" : busy === "reload" ? "正在重载配置…"
    : sfm ? "SFM 已连接" : status.engine === "external" ? "外部 sing-box 运行中"
    : !local ? "代理已关闭" : degraded ? "部分连接异常" : "代理运行中";

  function changeMode(mode: ProxyMode) {
    if (current === mode) return;
    const takeover = sfm && mode === "tun";
    const action = () => void run(`mode:${mode}`, () => client.proxySetMode(mode, { stopExternalSfm: takeover }),
      mode === "off" ? "已关闭内置代理" : `已切换为${modes[mode]}`);
    if (takeover || local || mode === "tun") {
      confirm({
        title: takeover ? "断开 SFM 并接管网络？" : mode === "off" ? "关闭内置代理？" : `切换到${modes[mode]}？`,
        description: takeover ? "将断开独立 SFM，由 U-Brain 的 TUN 接管系统流量。切换期间网络可能短暂中断。"
          : mode === "off" ? "正在使用代理的连接将中断，部分网站可能无法访问。" : "切换代理模式可能使当前网络短暂中断。",
        label: takeover ? "断开并接管" : mode === "off" ? "关闭代理" : "确认切换", danger: mode === "off", action,
      });
    } else action();
  }

  return (
    <section className="net-box net-engine" id="network-engine" aria-label="代理状态">
      <div className="net-hero" data-state={degraded ? "warn" : sfm || status.running ? "active" : "off"}>
        <NetworkArt />
        <div className="net-identity">
          <div className="net-orb" aria-hidden="true"><Icon name="globe" size={32} /><i /></div>
          <div className="net-summary">
            <h3 aria-live="polite">{headline}</h3>
            <div className="net-exit">
              {status.running && exit ? <>
                <span>{auto ? "自动选择" : "当前出口"}</span>
                <strong title={exit}>{exit === "direct" ? "直连" : exit}</strong>
                {delay != null && <span>{delay} ms</span>}
              </> : sfm ? "当前由独立 SFM 管理网络" : local ? "正在读取出口信息"
                : status.binaryPath ? `内核已就绪 · ${status.nodeCount} 个节点` : "未检测到 sing-box 内核"}
            </div>
          </div>
        </div>
        <div className="net-modes" role="group" aria-label="内置代理模式">
          {(Object.keys(modes) as ProxyMode[]).map((mode) => (
            <button key={mode} type="button" aria-pressed={current === mode} onClick={() => changeMode(mode)}
              disabled={!!busy || (mode === "tun" && !helperInstalled) || (sfm && mode === "system") || (mode === "off" && !local)}>
              {busy === `mode:${mode}` && <Spinner />}{modes[mode]}
            </button>
          ))}
        </div>
      </div>
      <div className="net-health">
        {status.engine === "u-brain-helper" && !sfm ? <>
          <div className="net-checks">
            {checks.map(([name, ok]) => {
              const result = ok == null ? "未检测" : ok ? "正常" : "失败";
              return <span key={name} data-result={result} aria-label={`${name} ${result}`} title={`${name} · ${result}`}>
                <Icon name={ok == null ? "clock" : ok ? "check-circle" : "x-circle"} size={16} />{name}{ok === false && "失败"}
              </span>;
            })}
          </div>
          <span className="net-time">{health ? `${time(health.checkedAt)} 检测` : "等待检测"}</span>
        </> : <span className="net-caption">{status.version || "sing-box"} · 混合端口 {status.mixedPort}</span>}
        <button type="button" className="net-details-toggle" aria-expanded={details} aria-controls="net-details"
          onClick={() => setDetails(!details)}>运行详情<Icon name="chevron-down" size={14} /></button>
      </div>
      <div className="net-details" id="net-details" hidden={!details}>
        <div>
          <p>内核 {status.version || "sing-box"}　·　混合端口 {status.mixedPort}　·　节点 {status.nodeCount} 个</p>
          {health?.lastSwitch && <p>上次自动切换 {time(health.lastSwitch.at)}　{health.lastSwitch.from} → {health.lastSwitch.to}</p>}
          {!!health?.cooling.length && <p>冷却中　{health.cooling.join("、")}</p>}
        </div>
        {local && <Button size="sm" disabled={!!busy} icon={<Icon name="refresh" />} onClick={() => confirm({
          title: "重载代理配置？", description: restartNotice, label: "重载",
          action: () => void run("reload", () => client.proxyReload(), "配置已重载"),
        })}>重载配置</Button>}
      </div>
      {health && health.failures > 0 && <Notice>{health.failures === 1 ? "将复查当前节点" : "暂无可用备用节点"}</Notice>}
      {status.canImportLegacy && <Notice icon="download">
        检测到本机 sing-box 配置，可导入订阅、节点和分流规则。
        <Button disabled={!!busy} size="sm" loading={busy === "import"} onClick={() => void run("import", async () => {
          const res = await client.proxyImportLegacy();
          push({ message: `已导入 ${res.importedSubscriptions} 个订阅、${res.importedManualNodes} 个手动节点、${res.importedExistingNodes} 个已有节点和 ${res.importedRules} 条规则`, tone: "success" });
        })}>一键导入</Button>
      </Notice>}
      {!helperInstalled && <Notice icon="shield">
        使用 TUN 透明代理前，需授权安装网络守护。
        <Button size="sm" disabled={!!busy} loading={busy === "helper"} onClick={() => void run("helper", () => client.proxyInstallHelper(), "已安装并启动网络守护")}>授权安装</Button>
      </Notice>}
      {sfm && helperInstalled && <Notice icon="info">
        选择 TUN 透明代理将断开独立 SFM。
        <Button size="sm" disabled={!!busy} onClick={() => changeMode("tun")}>由 U-Brain 接管</Button>
      </Notice>}
      {status.lastError && <div className="net-error" role="alert">最近错误　{status.lastError}</div>}
    </section>
  );
}

function Notice({ icon = "alert", children }: { icon?: IconName; children: ReactNode }) {
  return <div className="net-notice"><Icon name={icon} />{children}</div>;
}

function Latency({ delay }: { delay: number | null | undefined }) {
  if (delay === undefined) return <span className="net-caption">未测速</span>;
  if (delay === null) return <span className="net-unreachable">无响应</span>;
  const strength = delay < 150 ? 4 : delay < 300 ? 3 : delay < 500 ? 2 : 1;
  return (
    <span className="net-latency" data-slow={strength < 3}>
      <span aria-hidden="true">{[1, 2, 3, 4].map((n) => <i key={n} data-lit={n <= strength} />)}</span>
      {delay} ms
    </span>
  );
}

function Nodes({ overview, controls, delays, view, setView, onTest, onManage, onRefresh }: {
  overview: ProxyOverviewResponse;
  controls: Controls;
  delays: Delays;
  view: NodeView;
  setView: (view: NodeView) => void;
  onTest: (samples: Delays) => void;
  onManage: () => void;
  onRefresh: () => void;
}) {
  const { client } = useDaemon();
  const { query, groupName, sort } = view;
  const { status, groups } = overview;
  const { busy, run, push } = controls;
  const group = groups.find((g) => g.name === (groupName || status.activeGroup)) ?? groups[0];
  if (!group) {
    return (
      <div className="net-box net-empty">
        <Icon name="server" size={26} />
        <strong>{!status.nodeCount ? "还没有代理节点" : status.running ? "暂时无法读取节点" : "内置代理未启动"}</strong>
        <span>{!status.nodeCount ? "添加订阅并同步，或直接导入节点链接。" : status.running
          ? "请稍后重新读取代理状态。" : `已配置 ${status.nodeCount} 个节点，开启代理后即可切换和测速。`}</span>
        <div className="net-actions">
          <Button onClick={onManage}>管理订阅与节点</Button>
          {status.running && <Button onClick={onRefresh}>刷新状态</Button>}
        </div>
      </div>
    );
  }

  const automatic = isAuto(group);
  const auto = groups.find((g) => g.name === "auto" && isAuto(g));
  const shortcuts = automatic ? [] : ["auto", "direct"].filter((name) => group.all.includes(name));
  const nodes = group.all.filter((name) => !shortcuts.includes(name));
  const filtered = nodes.filter((name) => name.toLowerCase().includes(query.trim().toLowerCase()));
  if (sort !== "default") {
    filtered.sort((a, b) => {
      const left = delays[a];
      const right = delays[b];
      if (left == null || right == null) return Number(left == null) - Number(right == null);
      return sort === "asc" ? left - right : right - left;
    });
  }

  const option = (name: string, shortcut = false) => {
    const label = !shortcut ? name : name === "auto" ? "自动选择" : "直连";
    const subtitle = name === "auto" ? auto?.now || "自动选择低延迟节点" : "不经过代理节点";
    const selected = name === group.now;
    const testing = busy === `test:node:${name}` || busy === "test:group";
    const selecting = busy === `select:${name}`;
    return (
      <div className={shortcut ? "net-option net-shortcut net-box" : "net-option"} key={name} data-selected={selected}>
        <button type="button" className="net-select" aria-pressed={selected} aria-label={label}
          disabled={!!busy || automatic} aria-disabled={selected || automatic}
          onClick={() => {
            if (selected || automatic) return;
            void run(`select:${name}`, () => client.proxySelectNode(group.name, name), `已切换到${label}`);
          }}>
          {shortcut ? <span className="net-glyph"><Icon name={name === "auto" ? "sparkles" : "globe"} size={20} /></span>
            : <span className="net-radio">{selecting ? <Spinner /> : selected && <Icon name="check" size={12} />}</span>}
          <span className="net-option-copy">
            <span className="net-label">
              <strong title={label}>{label}</strong>
              {selected && <span className="net-badge">{automatic ? "优选" : "当前"}</span>}
              {status.health?.cooling.includes(name) && <span className="net-badge warn">冷却中</span>}
            </span>
            {shortcut && <span className="net-caption" title={subtitle}>{subtitle}</span>}
          </span>
          {selecting && shortcut ? <Spinner /> : testing ? <span className="net-caption">测速中…</span>
            : <Latency delay={delays[name]} />}
        </button>
        <IconButton label={`测试延迟 · ${label}`} disabled={!!busy} onClick={() => void run(`test:node:${name}`, async () => {
          const res = await client.proxyTestDelay(name);
          onTest({ [name]: res.delay });
          if (res.delay === null) push({ message: res.error || "节点测速失败", tone: "warn" });
        })}>{testing ? <Spinner /> : <Icon name="activity" size={16} />}</IconButton>
      </div>
    );
  };

  return <>
    {shortcuts.length > 0 && <div className="net-shortcuts">{shortcuts.map((name) => option(name, true))}</div>}
    <section className="net-box" aria-label="节点列表">
      <div className="net-toolbar">
        <div className="net-group">
          <h3>{group.name === "proxy" ? "全部节点" : group.name === "auto" ? "自动优选组" : group.name}</h3>
          <span className="net-count">{query ? `${filtered.length}/` : ""}{nodes.length}</span>
          {groups.length > 1 && <>
            <Icon name="chevron-down" size={14} />
            <select aria-label="查看节点组" value={group.name} onChange={(event) => setView({ ...view, groupName: event.target.value, query: "" })}>
              {groups.map((g) => <option key={g.name} value={g.name}>
                {g.name === "proxy" ? "全部节点 · proxy" : g.name === "auto" ? "自动优选组 · auto" : g.name}
              </option>)}
            </select>
          </>}
        </div>
        <div className="net-actions">
          <SearchField label="搜索节点" placeholder="搜索节点" value={query} onChange={(query) => setView({ ...view, query })} />
          <button type="button" className="net-sort" aria-label={sort === "default" ? "按延迟升序" : sort === "asc" ? "按延迟降序" : "恢复默认顺序"}
            data-sorted={sort !== "default"} onClick={() => setView({ ...view, sort: sort === "default" ? "asc" : sort === "asc" ? "desc" : "default" })}>
            延迟<Icon name={sort === "default" ? "swap" : sort === "asc" ? "arrow-up" : "arrow-down"} size={14} />
          </button>
          <Button variant="primary" icon={<Icon name="gauge" size={16} />} disabled={!!busy} loading={busy === "test:group"}
            onClick={() => void run("test:group", async () => {
              const res = await client.proxyTestGroupDelay(group.name);
              const results = Object.fromEntries(group.all.map((name) => [name, res.delays[name] ?? null]));
              onTest(results);
              const count = nodes.filter((name) => results[name] != null).length;
              push({ message: `测速完成，${count}/${nodes.length} 个节点有响应`, tone: count === nodes.length ? "success" : "warn" });
            })}>全部测速</Button>
        </div>
      </div>
      {automatic && <Notice icon="info">此组由内核自动选择节点。要手动切换，请在节点组中选择「全部节点」。</Notice>}
      {filtered.map((name) => option(name))}
      {!filtered.length && <div className="net-empty">{query ? "没有匹配的节点" : "此组没有其他节点"}</div>}
    </section>
  </>;
}

function Library({ tab, overview, controls, edit }: {
  tab: "subs" | "rules"; overview: ProxyOverviewResponse; controls: Controls; edit: (editor: Editor) => void;
}) {
  const { client } = useDaemon();
  const { run, busy, confirm, push } = controls;
  const { subscriptions, manualNodes, rules, status } = overview;
  const running = owned(status);
  const sync = () => void run("sync", async () => {
    const result = await client.proxySyncSubscriptions();
    push({ message: `已同步 ${result.okSubs}/${result.totalSubs} 个订阅，共 ${result.totalNodes} 个节点${result.reloaded ? "，配置已重载" : ""}`,
      tone: result.errors.length ? "warn" : "success" });
  });

  function remove(kind: Editor, name: string, action: () => Promise<ProxyOverviewResponse>) {
    const label = { subscription: "订阅", manual: "节点", rule: "规则" }[kind];
    return <IconButton label={`删除${label} · ${name}`} className="net-delete" disabled={!!busy}
      onClick={() => confirm({
        title: `删除${label}？`, label: "删除", danger: true,
        description: `将移除「${name}」。${kind !== "subscription" && running ? restartNotice : ""}`,
        action: () => void run("delete", action, `已删除${label}`),
      })}><Icon name="trash" size={16} /></IconButton>;
  }

  function toolbar(title: string, count: number, kind: Editor) {
    return <div className="net-toolbar">
      <h3>{title}<span className="net-count">{count}</span></h3>
      <div className="net-actions">
        {kind === "subscription" && <Button variant="ghost" icon={<Icon name="refresh" />} disabled={!!busy || !count}
          loading={busy === "sync"} onClick={() => running
            ? confirm({ title: "同步所有订阅？", description: restartNotice, label: "同步订阅", action: sync }) : sync()}>同步订阅</Button>}
        <Button variant={kind === "manual" ? "secondary" : "primary"} icon={<Icon name="plus" />}
          disabled={!!busy} onClick={() => edit(kind)}>{editors[kind]}</Button>
      </div>
    </div>;
  }

  if (tab === "rules") return (
    <section className="net-box">
      {toolbar("自定义规则", rules.length, "rule")}
      {rules.map((rule) => (
        <div className="net-item" key={rule.id}>
          <span className="net-glyph"><Icon name="sliders" /></span>
          <div className="net-copy"><strong>{rule.value}</strong><span>{kinds[rule.kind]}{rule.note && ` · ${rule.note}`}</span></div>
          <span className={`net-badge ${rule.outbound}`}>{policies[rule.outbound]}</span>
          {remove("rule", rule.value, () => client.proxyRemoveRule(rule.id))}
        </div>
      ))}
      {!rules.length && <div className="net-empty">暂无自定义规则，已内置 Tailscale、私网与中国大陆直连规则。</div>}
    </section>
  );

  return <>
    <section className="net-box">
      {toolbar("订阅来源", subscriptions.length, "subscription")}
      {subscriptions.map((sub) => (
        <div className="net-item" key={sub.id}>
          <span className="net-glyph"><Icon name="link" /></span>
          <div className="net-copy">
            <strong>{sub.name}</strong>
            <span>{sub.urlMasked} · {sub.lastSyncAt ? `上次同步 ${new Date(sub.lastSyncAt).toLocaleString("zh-CN", { hour12: false })}` : "尚未同步"}</span>
            {sub.lastError && <span className="net-unreachable">{sub.lastError}</span>}
          </div>
          <span className="net-caption">{sub.nodeCount} 个节点</span>
          {remove("subscription", sub.name, () => client.proxyRemoveSubscription(sub.id))}
        </div>
      ))}
      {!subscriptions.length && <div className="net-empty">添加订阅地址后，点击「同步订阅」获取节点。</div>}
    </section>
    <section className="net-box">
      {toolbar("手动节点", manualNodes.length, "manual")}
      {manualNodes.map((node) => (
        <div className="net-item" key={node.tag}>
          <span className="net-glyph"><Icon name="server" /></span>
          <div className="net-copy">
            <strong>{node.tag}</strong>
            <span>{node.type.toUpperCase()} · {node.serverMasked}{node.serverPort && `:${node.serverPort}`}</span>
          </div>
          {remove("manual", node.tag, () => client.proxyRemoveManualNode(node.tag))}
        </div>
      ))}
      {!manualNodes.length && <div className="net-empty">可从分享链接批量导入节点。</div>}
    </section>
  </>;
}

function EditorDialog({ editor, controls, running, close }: {
  editor: Editor; controls: Controls; running: boolean; close: () => void;
}) {
  const { client } = useDaemon();
  const { run, busy, push } = controls;
  const [kind, setKind] = useState<ProxyRuleKind>("ip_cidr");
  const [value, setValue] = useState("");
  const examples = { ip_cidr: "192.0.2.0/24", domain: "www.example.com", domain_suffix: "example.com", domain_keyword: "example" };
  const dismiss = () => { if (!busy) close(); };

  async function submit(form: FormData) {
    if (!value.trim() || busy) return;
    const success = await run("save", async () => {
      if (editor === "subscription") {
        const name = String(form.get("name") || "").trim();
        const next = await client.proxyAddSubscription({ url: value.trim(), ...(name ? { name } : {}) });
        push({ message: "已添加订阅，点击「同步订阅」获取节点", tone: "success" });
        return next;
      }
      if (editor === "manual") {
        const result = await client.proxyAddManualLinks(value.trim());
        push({ message: `已添加 ${result.added} 个手动节点${result.skippedUnsupported ? `，跳过 ${result.skippedUnsupported} 个不支持的链接` : ""}`,
          tone: result.skippedUnsupported ? "warn" : "success" });
        return result.overview;
      }
      const note = String(form.get("note") || "").trim();
      return client.proxyAddRule({ kind, value: value.trim(), outbound: form.get("outbound") as ProxyRuleOutbound, ...(note ? { note } : {}) });
    }, editor === "rule" ? "已添加规则" : undefined);
    if (success) close();
  }

  return (
    <Dialog open title={editors[editor]} onClose={dismiss}
      footer={<>
        <Button variant="ghost" onClick={dismiss} disabled={!!busy}>取消</Button>
        <Button variant="primary" type="submit" form="net-editor" loading={!!busy} disabled={!value.trim()}>
          {editor === "manual" ? "导入节点" : editors[editor]}
        </Button>
      </>}>
      <form id="net-editor" autoComplete="off" className="net-editor" onSubmit={(event) => {
        event.preventDefault();
        void submit(new FormData(event.currentTarget));
      }}>
        {editor === "subscription" ? <>
          <div><label htmlFor="net-url">订阅地址</label>
            <Input id="net-url" label="订阅地址" secret placeholder="https://…" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} required />
          </div>
          <label>订阅名称（可选）<input className="field-control" name="name" placeholder="例如，个人订阅" /></label>
        </> : editor === "manual" ? <>
          <label>节点分享链接
            <textarea className="field-control" placeholder="每行一个链接，或粘贴 Base64 内容" rows={5} spellCheck={false}
              value={value} onChange={(e) => setValue(e.target.value)} required />
          </label>
          <p>支持 VLESS、HY2、Trojan、SS、VMess 和 TUIC。</p>
        </> : <>
          <label>匹配类型
            <select className="field-control" value={kind} onChange={(e) => setKind(e.target.value as ProxyRuleKind)}>
              {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label>匹配内容<input className="field-control" value={value} placeholder={examples[kind]} required
            onChange={(e) => setValue(e.target.value)} /></label>
          <label>处理方式
            <select className="field-control" name="outbound">
              {Object.entries(policies).map(([key, label]) => <option key={key} value={key}>{label}（{key}）</option>)}
            </select>
          </label>
          <label>备注（可选）<input className="field-control" name="note" /></label>
        </>}
        {editor !== "subscription" && running && <p className="net-caution"><Icon name="info" />{restartNotice}</p>}
      </form>
    </Dialog>
  );
}

function Connections({ controls, running }: { controls: Controls; running: boolean }) {
  const { client } = useDaemon();
  const { busy, run, confirm } = controls;
  const [query, setQuery] = useState("");
  const [connections, setConnections] = useState<ProxyConnectionView[] | null>(null);
  const [failed, setFailed] = useState(false);

  // This component only mounts on the live tab. Never overlap slow requests.
  useEffect(() => {
    if (!running || busy) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        if (document.hidden) return;
        const res = await client.proxyConnections();
        if (!disposed) {
          setConnections(res.connections);
          setFailed(false);
        }
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        if (!disposed) timer = setTimeout(update, 3000);
      }
    };
    void update();
    return () => { disposed = true; clearTimeout(timer); };
  }, [client, running, busy]);

  if (!running) return <div className="net-box net-empty"><Icon name="activity" size={24} />开启代理后可查看实时连接与命中规则。</div>;
  const keyword = query.toLowerCase().trim();
  const filtered = (connections ?? []).filter((c) => !keyword ||
    [c.host, c.destinationIP, c.destinationPort, c.network, c.rule, c.rulePayload, ...c.chains].some((part) => part.toLowerCase().includes(keyword)));
  return (
    <section className="net-box">
      <div className="net-toolbar">
        <h3>活跃连接<span className="net-count">{keyword ? `${filtered.length}/` : ""}{connections?.length ?? "—"}</span></h3>
        <div className="net-actions">
          <SearchField label="筛选连接" placeholder="域名、IP、规则或出口" value={query} onChange={setQuery} />
          <Button variant="danger" disabled={!!busy || !connections?.length} onClick={() => confirm({
            title: "断开全部连接？", description: "所有活跃连接都将中断，包括当前筛选结果之外的连接。", label: "全部断开", danger: true,
            action: () => void run("close:all", () => client.proxyCloseAllConnections(), "已断开全部活跃连接"),
          })}>全部断开</Button>
        </div>
      </div>
      {failed && <Notice>读取连接失败，正在重试…</Notice>}
      {!failed && !connections && <div className="net-empty"><Spinner />读取连接中…</div>}
      {connections && !filtered.length && <div className="net-empty">{keyword ? "没有匹配的连接" : "暂无活跃连接"}</div>}
      {filtered.map((c) => (
        <div key={c.id} className="net-item">
          <span className="net-badge">{c.network.toUpperCase()}</span>
          <div className="net-copy">
            <strong>{c.host || c.destinationIP}:{c.destinationPort}</strong>
            <span>出口　{c.chains.join(" → ") || "—"}　·　规则　{c.rule || "final"} {c.rulePayload}</span>
          </div>
          <IconButton className="net-delete" label={`断开连接 · ${c.host || c.destinationIP}`} disabled={!!busy}
            onClick={() => void run(`close:${c.id}`, () => client.proxyCloseConnection(c.id), "已断开连接")}>
            <Icon name="x" />
          </IconButton>
        </div>
      ))}
    </section>
  );
}
