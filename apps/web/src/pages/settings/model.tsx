import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AcpPresetId,
  AddProviderBody,
  ApiFormat,
  ApiPresetId,
  ModelRef,
  ToolThinkingLevel,
  UnifiedAcpPreset,
  UnifiedApiPreset,
  UnifiedModelsView,
  UnifiedProviderView,
} from "@you-brain/core/http/types.js";

import { BrowserDaemonError } from "../../api/client.js";
import { Button } from "../../components/button.js";
import { Card } from "../../components/card.js";
import { Chip } from "../../components/chip.js";
import { Dialog } from "../../components/dialog.js";
import { EmptyState } from "../../components/empty.js";
import { Icon, type IconName } from "../../components/icons.js";
import { Input, SearchField } from "../../components/input.js";
import { Segmented } from "../../components/segmented.js";
import { Select, type SelectOption } from "../../components/select.js";
import { SkeletonRow } from "../../components/skeleton.js";
import { Toggle } from "../../components/toggle.js";
import { useToast } from "../../components/toast.js";
import { useDaemon } from "../../daemon-context.js";
import { quotaOptions } from "../panel/quota.js";
import { useQuota } from "../panel/use-quota.js";
import { useQuotaSelection } from "../panel/use-quota-selection.js";
import { SettingRow } from "./setting-row.js";

function refKey(ref: ModelRef | null): string {
  return ref ? JSON.stringify([ref.providerId, ref.model]) : "";
}

function parseRefKey(raw: string): ModelRef | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { providerId: parsed[0], model: parsed[1] };
    }
  } catch {
    // Ignore malformed value.
  }
  return null;
}

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof BrowserDaemonError && caught.message ? caught.message : fallback;
}

function visibleModels(p: UnifiedProviderView): string[] {
  return p.models.filter((m) => !p.hidden.includes(m));
}

function envToLines(env?: Record<string, string>): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function linesToEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function buildModelOptions(
  providers: readonly UnifiedProviderView[],
  opts: { allowAcp: boolean; emptyLabel?: string; en: boolean },
): SelectOption[] {
  const ordered = [
    ...providers.filter((p) => p.enabled && p.kind === "api"),
    ...(opts.allowAcp ? providers.filter((p) => p.enabled && p.kind === "acp") : []),
    ...providers.filter((p) => p.enabled && p.kind === "cli"),
  ];
  const out: SelectOption[] = [];
  if (opts.emptyLabel) {
    out.push({ value: "", label: opts.emptyLabel });
  }
  for (const p of ordered) {
    const models = visibleModels(p);
    const list = models.length > 0 ? models : p.kind === "cli" ? [""] : [];
    const groupLabel =
      p.kind === "api"
        ? p.name
        : p.kind === "acp"
          ? `${p.name} (ACP)`
          : `${p.name} (${opts.en ? "CLI" : "本机 CLI"})`;
    for (const m of list) {
      out.push({
        value: refKey({ providerId: p.id, model: m }),
        label: m || (opts.en ? `${p.name} · Default` : `${p.name} · 默认`),
        group: groupLabel,
      });
    }
  }
  return out;
}

type CatalogItem =
  | { key: string; kind: "existing"; provider: UnifiedProviderView; section: "api" | "acp" | "cli" }
  | { key: string; kind: "api-preset"; preset: UnifiedApiPreset; section: "api" }
  | { key: string; kind: "acp-preset"; preset: UnifiedAcpPreset; section: "acp" };

function RoleField({
  icon,
  title,
  hint,
  children,
}: {
  icon: IconName;
  title: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="um-role-field" role="group" aria-label={title}>
      <h4>
        <Icon name={icon} />
        {title}
      </h4>
      <div className="um-role-control">{children}</div>
      <p>{hint}</p>
    </div>
  );
}

export function ModelSection() {
  const { t, language, client, status } = useDaemon();
  const en = language === "en";
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const { push } = useToast();
  const { selected, setChecked } = useQuotaSelection(status?.captures);
  const { quota } = useQuota();
  const quotaChoices = quotaOptions(quota);

  const [view, setView] = useState<UnifiedModelsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [activeKey, setActiveKey] = useState<string>("");
  const [providerQuery, setProviderQuery] = useState("");
  const sidebarList = useRef<HTMLDivElement>(null);
  const activeButton = useRef<HTMLButtonElement>(null);
  const [testState, setTestState] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [addingKind, setAddingKind] = useState<"api" | "acp" | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setView(await client.modelsView());
    } catch (caught) {
      setLoadError(errorText(caught, tr("无法读取模型配置", "Failed to load model settings")));
    }
  }, [client, en]);

  useEffect(() => {
    void load();
  }, [load]);

  const runAction = async (key: string, task: () => Promise<UnifiedModelsView>, silent = false) => {
    setBusyId(key);
    try {
      const next = await task();
      setView(next);
      if (!silent && next.message) push({ tone: "success", message: next.message });
      return next;
    } catch (caught) {
      push({ tone: "danger", message: errorText(caught, tr("操作失败", "Action failed")) });
      return null;
    } finally {
      setBusyId(null);
    }
  };

  const runTest = async (id: string, model?: string, key?: string) => {
    const slot = key ?? id;
    setBusyId(`test:${slot}`);
    try {
      const res = await client.testModelProvider(id, model);
      setTestState((prev) => ({ ...prev, [slot]: res }));
      push({ tone: res.ok ? "success" : "danger", message: res.message });
    } catch (caught) {
      const message = errorText(caught, tr("测试失败", "Test failed"));
      setTestState((prev) => ({ ...prev, [slot]: { ok: false, message } }));
      push({ tone: "danger", message });
    } finally {
      setBusyId(null);
    }
  };

  const providers = view?.providers ?? [];
  const roles = view?.roles;

  // Build Alma-style unified left catalog: existing providers + unconfigured predefined API & ACP presets.
  const catalog = useMemo<CatalogItem[]>(() => {
    if (!view) return [];
    const items: CatalogItem[] = [];
    const coveredApiPresets = new Set<string>();
    const coveredAcpPresets = new Set<string>();

    // Existing API providers first (enabled first).
    const existingApi = [...providers.filter((p) => p.kind === "api")].sort(
      (a, b) => Number(b.enabled) - Number(a.enabled),
    );
    for (const p of existingApi) {
      items.push({ key: `p:${p.id}`, kind: "existing", provider: p, section: "api" });
      if (p.preset && p.preset !== "custom") coveredApiPresets.add(p.preset);
    }
    for (const preset of view.apiPresets) {
      if (preset.id === "custom" || coveredApiPresets.has(preset.id)) continue;
      items.push({ key: `preset-api:${preset.id}`, kind: "api-preset", preset, section: "api" });
    }

    // Existing ACP providers (enabled first) + remaining Alma ACP presets.
    const existingAcp = [...providers.filter((p) => p.kind === "acp")].sort(
      (a, b) => Number(b.enabled) - Number(a.enabled),
    );
    for (const p of existingAcp) {
      items.push({ key: `p:${p.id}`, kind: "existing", provider: p, section: "acp" });
      if (p.acpPreset && p.acpPreset !== "custom") coveredAcpPresets.add(p.acpPreset);
    }
    for (const preset of view.acpPresets) {
      if (preset.id === "custom" || coveredAcpPresets.has(preset.id)) continue;
      items.push({ key: `preset-acp:${preset.id}`, kind: "acp-preset", preset, section: "acp" });
    }

    // Local CLI subscriptions.
    for (const p of providers.filter((item) => item.kind === "cli")) {
      items.push({ key: `p:${p.id}`, kind: "existing", provider: p, section: "cli" });
    }
    return items;
  }, [view, providers]);

  const filteredCatalog = useMemo(() => {
    const q = providerQuery.trim().toLowerCase();
    if (!q) return catalog;
    return catalog.filter((item) => {
      if (item.kind === "existing") {
        return (
          item.provider.name.toLowerCase().includes(q) ||
          item.provider.id.toLowerCase().includes(q) ||
          (item.provider.acpCommand ?? "").toLowerCase().includes(q)
        );
      }
      return item.preset.label.toLowerCase().includes(q) || item.preset.id.toLowerCase().includes(q);
    });
  }, [catalog, providerQuery]);

  // Select first item by default once loaded.
  useEffect(() => {
    if (!catalog.length) return;
    if (!activeKey || !catalog.some((i) => i.key === activeKey)) {
      setActiveKey(catalog[0]!.key);
    }
  }, [catalog, activeKey]);

  const activeItem = catalog.find((i) => i.key === activeKey) ?? catalog[0] ?? null;

  // 切换服务商可能让详情和列表同时变矮。只滚动列表，保持设置页的位置。
  useLayoutEffect(() => {
    const list = sidebarList.current;
    const item = activeButton.current;
    if (!list || !item) return;
    const reveal = () => {
      const bounds = list.getBoundingClientRect();
      const row = item.getBoundingClientRect();
      if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
      else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [activeItem?.key, providerQuery]);

  const bgOptions = useMemo(() => buildModelOptions(providers, { allowAcp: false, en }), [providers, en]);
  const consolidateOptions = useMemo(
    () =>
      buildModelOptions(providers, {
        allowAcp: false,
        emptyLabel: tr("跟随后台 / 工具模型", "Same as background / tool model"),
        en,
      }),
    [providers, en],
  );
  const chatOptions = useMemo(
    () =>
      buildModelOptions(providers, {
        allowAcp: true,
        emptyLabel: tr("跟随后台 / 工具模型", "Same as background / tool model"),
        en,
      }),
    [providers, en],
  );
  const visionOptions = useMemo(
    () =>
      buildModelOptions(providers, {
        allowAcp: false,
        emptyLabel: tr("关闭（不启用独立识图模型）", "Off (no dedicated vision model)"),
        en,
      }),
    [providers, en],
  );
  const codingAgentOptions = useMemo<SelectOption[]>(() => {
    const acps = providers.filter((p) => p.enabled && p.kind === "acp");
    return [
      { value: "__auto__", label: tr("自动选择", "Auto") },
      { value: "__claude_code__", label: "Claude Code" },
      { value: "__builtin__", label: tr("内置 Agent（使用对话模型）", "Built-in (use chat model)") },
      ...acps.map((p) => ({ value: p.id, label: p.name })),
    ];
  }, [providers, en]);

  const thinkingOptions = useMemo(
    () => [
      { value: "minimal", label: tr("最少", "Least") },
      { value: "low", label: tr("低", "Low") },
      { value: "medium", label: tr("中", "Medium") },
      { value: "high", label: tr("高", "High") },
      { value: "default", label: tr("模型默认", "Default") },
    ],
    [en],
  );

  const bgProvider = roles?.background ? providers.find((p) => p.id === roles.background?.providerId) : undefined;
  const bgIsSlowCli = bgProvider?.kind === "cli";

  const ensureOption = (options: SelectOption[], ref: ModelRef | null): SelectOption[] => {
    const key = refKey(ref);
    if (!key || options.some((o) => o.value === key)) return options;
    const p = providers.find((item) => item.id === ref?.providerId);
    const label = p ? `${p.name} · ${ref?.model || tr("默认", "Default")}` : `${ref?.providerId}:${ref?.model}`;
    return [{ value: key, label: `${label} (${tr("未启用或已隐藏", "inactive")})` }, ...options];
  };

  if (!view) {
    if (loadError) {
      return (
        <EmptyState
          icon="alert-circle"
          title={tr("读取模型配置失败", "Failed to load models")}
          description={loadError}
          action={<Button onClick={() => void load()}>{t("retry")}</Button>}
        />
      );
    }
    return (
      <Card>
        <SkeletonRow />
        <SkeletonRow />
        <SkeletonRow />
      </Card>
    );
  }

  const bgTest = testState["role:background"];
  const sections: Array<{ id: "api" | "acp" | "cli"; label: string }> = [
    { id: "api", label: tr("API 与网关", "APIs & Gateways") },
    { id: "acp", label: tr("ACP Agent", "ACP Providers") },
    { id: "cli", label: tr("本机 CLI 订阅", "Local CLIs") },
  ];

  return (
    <div className="um-stack">
      {/* 1. 模型角色分配（对齐 Alma General → Models） */}
      <Card>
        <div className="um-card-head">
          <div>
            <h3>{tr("模型角色分配", "Models")}</h3>
            <p>
              {tr(
                "一处配置，自动同步到 U-Brain 后台、Alma 与指挥台。每台设备独立保存，不跨设备覆盖。",
                "Configure once; syncs automatically to U-Brain background tasks, Alma, and Deck. Stored locally per device.",
              )}
            </p>
          </div>
        </div>

        <div className="um-role-grid">
          <div className="um-tool-role">
            <RoleField
              icon="cpu"
              title={tr("后台 / 工具模型", "Tool Model")}
              hint={tr(
                "处理话题、记忆、早报及 Alma 标题和工具筛选。Alma 限时 25 秒，建议用快速 HTTP API。",
                "For background tasks and Alma tools. Choose a fast HTTP API model for the 25s timeout.",
              )}
            >
              <Select
                label={tr("后台 / 工具模型", "Tool Model")}
                value={refKey(roles?.background ?? null)}
                placeholder={tr("选择后台 / 工具模型", "Select a model")}
                collapsibleGroups
                options={ensureOption(bgOptions, roles?.background ?? null)}
                onChange={(val) =>
                  void runAction("role:bg", () => client.updateModelRoles({ background: parseRefKey(val) }))
                }
              />
              <Button
                variant="secondary"
                loading={busyId === "test:role:background"}
                disabled={!roles?.background}
                onClick={() => {
                  if (roles?.background) {
                    void runTest(roles.background.providerId, roles.background.model, "role:background");
                  }
                }}
              >
                {tr("测试", "Test")}
              </Button>
            </RoleField>
            {bgIsSlowCli ? (
              <div className="um-warn-strip" role="status">
                <Chip tone="warn" dot>
                  {tr("CLI 子进程较慢", "Slow CLI subprocess")}
                </Chip>
                <span>
                  {tr(
                    "本机 CLI 订阅每次调用都要冷启动进程，Alma 工具模型有 25 秒超时限制，建议改选 HTTP API / 网关快模型。",
                    "Local CLI subscriptions spawn a subprocess per call and may exceed Alma's 25s Tool Model timeout.",
                  )}
                </span>
              </div>
            ) : null}

            {bgTest ? (
              <div className="um-test-strip" role="status">
                <Chip tone={bgTest.ok ? "success" : "danger"} dot>
                  {bgTest.ok ? tr("测试通过", "Passed") : tr("测试失败", "Failed")}
                </Chip>
                <span className={bgTest.ok ? "settings-inline-ok" : "settings-inline-bad"}>{bgTest.message}</span>
              </div>
            ) : null}
          </div>

          <RoleField
            icon="sliders"
            title={tr("工具模型思考强度", "Tool Model Thinking")}
            hint={tr("控制 Alma 工具模型的推理深度，越低响应越快。", "Reasoning depth for Alma Tool Model.")}
          >
            <Segmented
              label={tr("工具模型思考强度", "Tool Model Thinking")}
              value={roles?.toolThinking ?? "minimal"}
              options={thinkingOptions}
              onChange={(val) =>
                void runAction("role:thinking", () =>
                  client.updateModelRoles({ toolThinking: val as ToolThinkingLevel }),
                )
              }
            />
          </RoleField>

          <RoleField
            icon="sparkles"
            title={tr("深度沉淀模型", "Consolidation Model")}
            hint={tr("用于每日数字分身沉淀，默认沿用后台模型。", "Used for daily consolidation; defaults to Tool Model.")}
          >
            <Select
              label={tr("深度沉淀模型", "Consolidation Model")}
              value={refKey(roles?.consolidate ?? null)}
              collapsibleGroups
              options={ensureOption(consolidateOptions, roles?.consolidate ?? null)}
              onChange={(val) =>
                void runAction("role:consolidate", () => client.updateModelRoles({ consolidate: parseRefKey(val) }))
              }
            />
          </RoleField>

          <RoleField
            icon="message"
            title={tr("默认对话模型", "Default Chat Model")}
            hint={tr("Alma 新会话使用，支持 API、Magpie、ACP 和本机 CLI。", "Default model for new Alma chats.")}
          >
            <Select
              label={tr("默认对话模型", "Default Chat Model")}
              value={refKey(roles?.chat ?? null)}
              collapsibleGroups
              options={ensureOption(chatOptions, roles?.chat ?? null)}
              onChange={(val) =>
                void runAction("role:chat", () => client.updateModelRoles({ chat: parseRefKey(val) }))
              }
            />
          </RoleField>

          <RoleField
            icon="image"
            title={tr("视觉模型", "Vision Model")}
            hint={tr("为不支持识图的模型描述图片，同步至 Alma。", "Describes images for models without vision.")}
          >
            <Select
              label={tr("视觉模型", "Vision Model")}
              value={refKey(roles?.vision ?? null)}
              collapsibleGroups
              options={ensureOption(visionOptions, roles?.vision ?? null)}
              onChange={(val) =>
                void runAction("role:vision", () => client.updateModelRoles({ vision: parseRefKey(val) }))
              }
            />
          </RoleField>

          <RoleField
            icon="code"
            title={tr("编码 Agent", "Coding Agent")}
            hint={tr(
              "同步至 Alma。下方启用的 ACP 也会出现在这里。",
              "Synced to Alma Coding Agent: Auto, Claude Code, Built-in, or any enabled ACP provider.",
            )}
          >
            <Select
              label={tr("编码 Agent", "Coding Agent")}
              value={roles?.codingAgent ?? "__auto__"}
              options={codingAgentOptions}
              onChange={(val) =>
                void runAction("role:coding", () => client.updateModelRoles({ codingAgent: val }))
              }
            />
          </RoleField>
        </div>
      </Card>

      {/* 2. 服务商管理（1:1 复刻 Alma 左侧列表 + 右侧详情双栏结构） */}
      <Card>
        <div className="um-card-head">
          <div>
            <h3>{tr("服务商与模型池", "Providers")}</h3>
            <p>
              {tr(
                "API Key 仅存于本机钥匙串，通过本地代理转发给 Alma。",
                "Select a provider to configure its connection and models. API keys stay in the local keychain and are proxied to Alma.",
              )}
            </p>
          </div>
          <div className="um-head-actions">
            <Button
              variant="ghost"
              size="sm"
              loading={busyId === "refresh:all"}
              disabled={busyId !== null}
              onClick={() =>
                void (async () => {
                  setBusyId("refresh:all");
                  let ok = 0;
                  let failed = 0;
                  for (const item of providers.filter((p) => p.enabled)) {
                    try {
                      const next = await client.refreshModelProvider(item.id);
                      setView(next);
                      ok++;
                    } catch {
                      failed++;
                    }
                  }
                  setBusyId(null);
                  push({
                    tone: failed > 0 && ok === 0 ? "danger" : "success",
                    message: tr(
                      `已刷新 ${ok} 个服务商${failed > 0 ? `，${failed} 个未能拉取` : ""}`,
                      `Refreshed ${ok} provider(s)${failed > 0 ? `, ${failed} failed` : ""}`,
                    ),
                  });
                })()
              }
            >
              <Icon name="refresh" size={14} />
              {tr("刷新全部", "Refresh all")}
            </Button>
            <Button variant="primary" size="sm" onClick={() => setAddingKind("api")}>
              <Icon name="plus" size={14} />
              {tr("自定义 API", "Custom API")}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setAddingKind("acp")}>
              <Icon name="plus" size={14} />
              {tr("自定义 ACP", "Custom ACP")}
            </Button>
          </div>
        </div>

        <div className="um-master-detail">
          {/* 左侧：全部预置 + 已配服务商列表 */}
          <aside className="um-sidebar">
            <div className="um-sidebar-search">
              <SearchField
                label={tr("搜索服务商", "Search providers")}
                value={providerQuery}
                placeholder={tr("搜索服务商…", "Search providers…")}
                onChange={setProviderQuery}
              />
            </div>
            <div className="um-sidebar-list" ref={sidebarList}>
              {filteredCatalog.length === 0 ? (
                <div className="um-empty">{tr("没有匹配的服务商", "No matching providers")}</div>
              ) : null}
              {sections.map((sec) => {
                const groupItems = filteredCatalog.filter((i) => i.section === sec.id);
                if (groupItems.length === 0) return null;
                return (
                  <div key={sec.id} className="um-sidebar-group">
                    <div className="um-sidebar-group-title">
                      {sec.label}
                      <span>{groupItems.length}</span>
                    </div>
                    {groupItems.map((item) => {
                      const isActive = activeItem?.key === item.key;
                      const isEnabled = item.kind === "existing" && item.provider.enabled;
                      const needsKey = item.kind === "existing" && item.provider.kind === "api" && item.provider.needsApiKey;
                      const count =
                        item.kind === "existing" ? visibleModels(item.provider).length : null;
                      const label = item.kind === "existing" ? item.provider.name : item.preset.label;
                      return (
                        <button
                          key={item.key}
                          type="button"
                          className={["um-sidebar-item", isActive ? "is-active" : ""].filter(Boolean).join(" ")}
                          ref={isActive ? activeButton : null}
                          aria-current={isActive ? "true" : undefined}
                          title={label}
                          onClick={() => setActiveKey(item.key)}
                        >
                          <span
                            className={[
                              "um-dot",
                              needsKey ? "is-warn" : isEnabled ? "is-on" : "is-off",
                            ].join(" ")}
                          />
                          <span className="um-sidebar-item-name">{label}</span>
                          {count !== null && count > 0 ? <span className="um-sidebar-item-count">{count}</span> : null}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </aside>

          {/* 右侧：当前选中服务商详情面板 */}
          <div className="um-detail">
            {!activeItem ? (
              <div className="um-empty">{tr("请选择一个服务商", "Select a provider")}</div>
            ) : activeItem.kind === "existing" ? (
              <ExistingProviderDetail
                key={activeItem.provider.id}
                provider={activeItem.provider}
                acpPresets={view.acpPresets}
                busyId={busyId}
                testResult={testState[activeItem.provider.id]}
                onRun={runAction}
                onTest={runTest}
                onDeleted={() => setActiveKey("")}
                en={en}
              />
            ) : activeItem.kind === "api-preset" ? (
              <PresetApiDetail
                key={activeItem.preset.id}
                preset={activeItem.preset}
                busy={busyId === "activate-preset"}
                en={en}
                onActivate={async (body) => {
                  const next = await runAction("activate-preset", () => client.addModelProvider(body));
                  const created = next?.providers.find(
                    (p) => p.kind === "api" && p.preset === activeItem.preset.id,
                  );
                  if (created) setActiveKey(`p:${created.id}`);
                }}
              />
            ) : (
              <PresetAcpDetail
                key={activeItem.preset.id}
                preset={activeItem.preset}
                busy={busyId === "activate-preset"}
                en={en}
                onActivate={async (body) => {
                  const next = await runAction("activate-preset", () => client.addModelProvider(body));
                  const created = next?.providers.find(
                    (p) => p.kind === "acp" && p.acpPreset === activeItem.preset.id,
                  );
                  if (created) setActiveKey(`p:${created.id}`);
                }}
              />
            )}
          </div>
        </div>
      </Card>

      {/* 3. 额度展示 */}
      <Card>
        <SettingRow title={t("settingsQuotaDisplay")} control="wide">
          <span className="settings-quota-options" role="group" aria-label={t("settingsQuotaDisplay")}>
            {quotaChoices.length === 0 ? <span>{t("settingsQuotaEmpty")}</span> : null}
            {quotaChoices.map(({ agent, label }) => (
              <label key={agent}>
                <input
                  type="checkbox"
                  checked={selected.has(agent)}
                  onChange={(event) => setChecked(agent, event.target.checked)}
                />
                {label}
              </label>
            ))}
          </span>
        </SettingRow>
      </Card>

      {/* 自定义 API / ACP 弹窗 */}
      {addingKind ? (
        <AddProviderDialog
          kind={addingKind}
          view={view}
          busy={busyId === "add"}
          en={en}
          onClose={() => setAddingKind(null)}
          onSubmit={async (body) => {
            setBusyId("add");
            try {
              const next = await client.addModelProvider(body);
              setView(next);
              const added = next.providers[next.providers.length - 1];
              if (added) setActiveKey(`p:${added.id}`);
              setAddingKind(null);
              if (next.message) push({ tone: "success", message: next.message });
            } catch (caught) {
              push({ tone: "danger", message: errorText(caught, tr("添加失败", "Failed to add provider")) });
            } finally {
              setBusyId(null);
            }
          }}
        />
      ) : null}
    </div>
  );
}

function ExistingProviderDetail({
  provider: p,
  acpPresets,
  busyId,
  testResult,
  onRun,
  onTest,
  onDeleted,
  en,
}: {
  provider: UnifiedProviderView;
  acpPresets: readonly UnifiedAcpPreset[];
  busyId: string | null;
  testResult?: { ok: boolean; message: string } | undefined;
  onRun: (key: string, task: () => Promise<UnifiedModelsView>, silent?: boolean) => Promise<UnifiedModelsView | null>;
  onTest: (id: string, model?: string, key?: string) => Promise<void>;
  onDeleted: () => void;
  en: boolean;
}) {
  const { client } = useDaemon();
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const acpPresetMeta = p.acpPreset ? acpPresets.find((x) => x.id === p.acpPreset) : undefined;

  const [name, setName] = useState(p.name);
  const [baseUrl, setBaseUrl] = useState(p.baseUrl ?? "");
  const [apiFormat, setApiFormat] = useState<ApiFormat>(p.apiFormat ?? "openai");
  const [apiKey, setApiKey] = useState("");
  const [replacingKey, setReplacingKey] = useState(false);
  const [acpCommand, setAcpCommand] = useState(p.acpCommand ?? "");
  const [acpArgs, setAcpArgs] = useState((p.acpArgs ?? []).join(" "));
  const [acpEnvText, setAcpEnvText] = useState(envToLines(p.acpEnv));
  const [acpAuthMethodId, setAcpAuthMethodId] = useState(p.acpAuthMethodId ?? acpPresetMeta?.authMethods?.[0]?.id ?? "");
  const [modelSearch, setModelSearch] = useState("");
  const [manualModel, setManualModel] = useState("");

  useEffect(() => {
    setName(p.name);
    setBaseUrl(p.baseUrl ?? "");
    setApiFormat(p.apiFormat ?? "openai");
    setAcpCommand(p.acpCommand ?? "");
    setAcpArgs((p.acpArgs ?? []).join(" "));
    setAcpEnvText(envToLines(p.acpEnv));
    setAcpAuthMethodId(p.acpAuthMethodId ?? acpPresetMeta?.authMethods?.[0]?.id ?? "");
  }, [p.name, p.baseUrl, p.apiFormat, p.acpCommand, p.acpArgs, p.acpEnv, p.acpAuthMethodId, acpPresetMeta]);

  const busy = busyId !== null;
  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return p.models;
    return p.models.filter((m) => (m || "default").toLowerCase().includes(q));
  }, [p.models, modelSearch]);

  const saveMeta = () => {
    if (p.kind === "api") {
      void onRun(`save:${p.id}`, async () => {
        const res = await client.updateModelProvider(p.id, {
          name: name.trim() || p.name,
          baseUrl: baseUrl.trim(),
          apiFormat,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        });
        setApiKey("");
        setReplacingKey(false);
        return res;
      });
    } else if (p.kind === "acp") {
      void onRun(`save:${p.id}`, () =>
        client.updateModelProvider(p.id, {
          name: name.trim() || p.name,
          acpCommand: acpCommand.trim(),
          acpArgs: acpArgs.trim() ? acpArgs.trim().split(/\s+/u) : [],
          acpEnv: linesToEnv(acpEnvText),
          acpAuthMethodId: acpAuthMethodId.trim() || null,
        }),
      );
    }
  };

  const toggleModel = (model: string, checked: boolean) => {
    const nextHidden = checked ? p.hidden.filter((m) => m !== model) : [...new Set([...p.hidden, model])];
    void onRun(`models:${p.id}`, () => client.updateModelProvider(p.id, { hidden: nextHidden }), true);
  };

  const addManualModel = () => {
    const val = manualModel.trim();
    if (!val) return;
    setManualModel("");
    void onRun(
      `models:${p.id}`,
      () =>
        client.updateModelProvider(p.id, {
          models: [...p.models, val],
          hidden: p.hidden.filter((m) => m !== val),
        }),
      true,
    );
  };

  return (
    <div className="um-detail-inner">
      <div className="um-detail-head">
        <div className="um-detail-title">
          <h4>{p.name}</h4>
          {p.kind === "api" && p.needsApiKey ? (
            <Chip tone="warn" dot>
              {tr("需补填 API Key", "API key needed")}
            </Chip>
          ) : null}
          {(p.kind === "acp" || p.kind === "cli") && p.installed === false ? (
            <Chip tone="danger" dot>
              {tr("本机未检测到命令", "Not installed")}
            </Chip>
          ) : null}
        </div>
        <Toggle
          checked={p.enabled}
          disabled={busy}
          label={`${p.name} ${tr("启用开关", "enabled")}`}
          onChange={(enabled) =>
            void onRun(`toggle:${p.id}`, () => client.updateModelProvider(p.id, { enabled }), true)
          }
        />
      </div>

      {p.kind === "api" ? (
        <div className="um-form-grid um-api-grid">
          <label className="um-field">
            <span>{tr("名称", "Name")}</span>
            <Input label={tr("名称", "Name")} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="um-field">
            <span>{tr("协议格式", "API Format")}</span>
            <Select
              label={tr("协议格式", "API Format")}
              value={apiFormat}
              options={[
                { value: "openai", label: "OpenAI Compatible" },
                { value: "anthropic", label: "Anthropic Messages" },
              ]}
              onChange={(v) => setApiFormat(v as ApiFormat)}
            />
          </label>
          <label className="um-field">
            <span>{tr("接口地址 (Base URL)", "Base URL")}</span>
            <Input
              label={tr("接口地址", "Base URL")}
              className="settings-mono"
              value={baseUrl}
              placeholder="https://…/v1"
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </label>
          <label className="um-field">
            <span>API Key</span>
            {p.hasApiKey && !replacingKey ? (
              <div className="um-inline-row">
                <Chip tone="success">{tr("已保存在本机钥匙串", "Stored in keychain")}</Chip>
                <button type="button" className="settings-textlink" onClick={() => setReplacingKey(true)}>
                  {tr("更换 Key", "Replace")}
                </button>
              </div>
            ) : (
              <Input
                label="API Key"
                secret
                autoComplete="new-password"
                value={apiKey}
                placeholder={p.requiresApiKey === false ? tr("可选（本机网关可留空）", "Optional") : tr("粘贴 API Key", "Paste API Key")}
                onChange={(e) => setApiKey(e.target.value)}
              />
            )}
          </label>
        </div>
      ) : null}

      {p.kind === "acp" ? (
        <div className="um-form-grid">
          <label className="um-field">
            <span>{tr("名称", "Name")}</span>
            <Input label={tr("名称", "Name")} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="um-field">
            <span>{tr("可执行命令", "Command")}</span>
            <Input
              label={tr("可执行命令", "Command")}
              className="settings-mono"
              value={acpCommand}
              placeholder="agy / codex-acp"
              onChange={(e) => setAcpCommand(e.target.value)}
            />
          </label>
          <label className="um-field um-field-wide">
            <span>{tr("启动参数（空格分隔）", "Args (space-separated)")}</span>
            <Input
              label={tr("启动参数", "Args")}
              className="settings-mono"
              value={acpArgs}
              placeholder="acp"
              onChange={(e) => setAcpArgs(e.target.value)}
            />
          </label>
          {acpPresetMeta?.authMethods && acpPresetMeta.authMethods.length > 0 ? (
            <label className="um-field um-field-wide">
              <span>{tr("认证方式", "Auth Method")}</span>
              <Select
                label={tr("认证方式", "Auth Method")}
                value={acpAuthMethodId}
                options={acpPresetMeta.authMethods.map((m) => ({ value: m.id, label: m.label }))}
                onChange={setAcpAuthMethodId}
              />
            </label>
          ) : null}
          <label className="um-field um-field-wide">
            <span>{tr("环境变量（可选，每行 KEY=VALUE）", "Environment variables (optional, KEY=VALUE per line)")}</span>
            <textarea
              className="um-textarea"
              rows={2}
              value={acpEnvText}
              placeholder="FOO=bar"
              onChange={(e) => setAcpEnvText(e.target.value)}
            />
          </label>
          {acpPresetMeta?.installHint ? (
            <div className="um-install-hint um-field-wide">
              <span>{tr("安装命令参考：", "Install: ")}</span>
              <code>{acpPresetMeta.installHint}</code>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="um-actions">
        {p.kind !== "cli" ? (
          <Button variant="primary" size="sm" loading={busyId === `save:${p.id}`} disabled={busy} onClick={saveMeta}>
            {tr("保存配置", "Save")}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          loading={busyId === `refresh:${p.id}`}
          disabled={busy}
          onClick={() => void onRun(`refresh:${p.id}`, () => client.refreshModelProvider(p.id))}
        >
          <Icon name="refresh" size={14} />
          {tr("刷新模型", "Refresh models")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          loading={busyId === `test:${p.id}`}
          disabled={busy}
          onClick={() => void onTest(p.id)}
        >
          {tr("测试连接", "Test")}
        </Button>
        {p.kind !== "cli" ? (
          <Button
            variant="danger"
            size="sm"
            loading={busyId === `del:${p.id}`}
            disabled={busy}
            onClick={() =>
              void onRun(`del:${p.id}`, () => client.deleteModelProvider(p.id)).then((res) => {
                if (res) onDeleted();
              })
            }
          >
            {tr("移除", "Remove")}
          </Button>
        ) : null}
      </div>

      {testResult ? (
        <div className="um-test-strip" role="status">
          <Chip tone={testResult.ok ? "success" : "danger"} dot>
            {testResult.ok ? tr("连接正常", "OK") : tr("连接失败", "Failed")}
          </Chip>
          <span className={testResult.ok ? "settings-inline-ok" : "settings-inline-bad"}>{testResult.message}</span>
        </div>
      ) : null}

      <div className="um-models-box">
        <div className="um-models-toolbar">
          <h5>
            {tr("可用模型", "Models")} <span>{visibleModels(p).length} / {p.models.length}</span>
          </h5>
          <SearchField
            label={tr("搜索模型", "Filter models")}
            value={modelSearch}
            placeholder={tr("搜索模型…", "Search models…")}
            onChange={setModelSearch}
          />
          {p.models.length > 0 ? (
            <div className="um-inline-row">
              <button
                type="button"
                className="settings-textlink"
                disabled={busy}
                onClick={() => void onRun(`models:${p.id}`, () => client.updateModelProvider(p.id, { hidden: [] }), true)}
              >
                {tr("全选", "All")}
              </button>
              <button
                type="button"
                className="settings-textlink"
                disabled={busy}
                onClick={() =>
                  void onRun(`models:${p.id}`, () => client.updateModelProvider(p.id, { hidden: [...p.models] }), true)
                }
              >
                {tr("全不选", "None")}
              </button>
            </div>
          ) : null}
        </div>

        {filteredModels.length === 0 ? (
          <div className="um-empty">
            {modelSearch.trim()
              ? tr("没有匹配的模型", "No matching models")
              : p.kind === "acp"
                ? tr("点击「刷新模型」或在 Alma 连接 ACP 时自动发现，也可以在下方手动补充。", "Click Refresh or add model IDs below.")
                : tr("暂无模型，点击「刷新模型」或在下方手动添加。", "No models yet. Click Refresh or add one below.")}
          </div>
        ) : (
          <div className="um-model-list">
            {filteredModels.map((m) => {
              const enabled = !p.hidden.includes(m);
              return (
                <label key={m || "__default__"} className="um-model-item" title={m}>
                  <input
                    type="checkbox"
                    checked={enabled}
                    disabled={busy}
                    onChange={(e) => toggleModel(m, e.target.checked)}
                  />
                  <span className="settings-mono">{m || tr("默认（自动）", "default (auto)")}</span>
                </label>
              );
            })}
          </div>
        )}

        <div className="um-manual-add">
          <Input
            label={tr("手动添加模型 ID", "Add model ID")}
            className="settings-mono"
            value={manualModel}
            placeholder={tr("手动输入模型 ID，如 glm-5.3-flash", "Add model ID manually…")}
            onChange={(e) => setManualModel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addManualModel();
              }
            }}
          />
          <Button variant="ghost" size="sm" disabled={busy || !manualModel.trim()} onClick={addManualModel}>
            {tr("添加", "Add")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function PresetApiDetail({
  preset,
  busy,
  en,
  onActivate,
}: {
  preset: UnifiedApiPreset;
  busy: boolean;
  en: boolean;
  onActivate: (body: AddProviderBody) => Promise<void>;
}) {
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const [baseUrl, setBaseUrl] = useState(preset.baseUrl);
  const [apiFormat, setApiFormat] = useState<ApiFormat>(preset.apiFormat);
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState(preset.defaultModel);

  return (
    <div className="um-detail-inner">
      <div className="um-detail-head">
        <div className="um-detail-title">
          <h4>{preset.label}</h4>
          <Chip tone="neutral">{tr("未启用", "Not configured")}</Chip>
        </div>
      </div>

      <div className="um-form-grid">
        <label className="um-field um-field-wide">
          <span>{tr("接口地址 (Base URL)", "Base URL")}</span>
          <Input
            label={tr("接口地址", "Base URL")}
            className="settings-mono"
            value={baseUrl}
            placeholder="https://…/v1"
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </label>
        <label className="um-field">
          <span>{tr("协议格式", "API Format")}</span>
          <Select
            label={tr("协议格式", "API Format")}
            value={apiFormat}
            options={[
              { value: "openai", label: "OpenAI Compatible" },
              { value: "anthropic", label: "Anthropic Messages" },
            ]}
            onChange={(v) => setApiFormat(v as ApiFormat)}
          />
        </label>
        <label className="um-field">
          <span>{tr("初始模型 ID（可选）", "Initial Model (optional)")}</span>
          <Input
            label={tr("初始模型 ID", "Initial Model")}
            className="settings-mono"
            value={modelId}
            placeholder={tr("留空则自动拉取", "Auto-fetch")}
            onChange={(e) => setModelId(e.target.value)}
          />
        </label>
        <label className="um-field um-field-wide">
          <span>API Key</span>
          <Input
            label="API Key"
            secret
            autoComplete="new-password"
            value={apiKey}
            placeholder={preset.requiresApiKey ? tr("填写 API Key 后启用", "Required API Key") : tr("可选（本机服务可留空）", "Optional")}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </label>
      </div>

      <div className="um-actions">
        <Button
          variant="primary"
          size="sm"
          loading={busy}
          disabled={busy || (preset.requiresApiKey && !apiKey.trim()) || !baseUrl.trim()}
          onClick={() =>
            void onActivate({
              kind: "api",
              preset: preset.id,
              name: preset.label,
              apiFormat,
              baseUrl: baseUrl.trim(),
              ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
              requiresApiKey: preset.requiresApiKey,
              models: modelId.trim() ? [modelId.trim()] : [],
              enabled: true,
            })
          }
        >
          {tr("启用并拉取模型", "Enable & fetch models")}
        </Button>
      </div>
    </div>
  );
}

function PresetAcpDetail({
  preset,
  busy,
  en,
  onActivate,
}: {
  preset: UnifiedAcpPreset;
  busy: boolean;
  en: boolean;
  onActivate: (body: AddProviderBody) => Promise<void>;
}) {
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const [command, setCommand] = useState(preset.command);
  const [args, setArgs] = useState(preset.args.join(" "));
  const [authMethod, setAuthMethod] = useState(preset.authMethods?.[0]?.id ?? "");
  const [envText, setEnvText] = useState("");

  return (
    <div className="um-detail-inner">
      <div className="um-detail-head">
        <div className="um-detail-title">
          <h4>{preset.label}</h4>
          <Chip tone="neutral">{tr("未启用", "Not enabled")}</Chip>
        </div>
      </div>

      <div className="um-form-grid">
        <label className="um-field">
          <span>{tr("可执行命令", "Command")}</span>
          <Input
            label={tr("可执行命令", "Command")}
            className="settings-mono"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
          />
        </label>
        <label className="um-field">
          <span>{tr("启动参数（空格分隔）", "Args")}</span>
          <Input
            label={tr("启动参数", "Args")}
            className="settings-mono"
            value={args}
            onChange={(e) => setArgs(e.target.value)}
          />
        </label>
        {preset.authMethods && preset.authMethods.length > 0 ? (
          <label className="um-field um-field-wide">
            <span>{tr("认证方式", "Auth Method")}</span>
            <Select
              label={tr("认证方式", "Auth Method")}
              value={authMethod}
              options={preset.authMethods.map((m) => ({ value: m.id, label: m.label }))}
              onChange={setAuthMethod}
            />
          </label>
        ) : null}
        <label className="um-field um-field-wide">
          <span>{tr("环境变量（可选，每行 KEY=VALUE）", "Env vars (optional)")}</span>
          <textarea
            className="um-textarea"
            rows={2}
            value={envText}
            placeholder="FOO=bar"
            onChange={(e) => setEnvText(e.target.value)}
          />
        </label>
        {preset.installHint ? (
          <div className="um-install-hint um-field-wide">
            <span>{tr("安装命令参考：", "Install: ")}</span>
            <code>{preset.installHint}</code>
          </div>
        ) : null}
      </div>

      <div className="um-actions">
        <Button
          variant="primary"
          size="sm"
          loading={busy}
          disabled={busy || !command.trim()}
          onClick={() =>
            void onActivate({
              kind: "acp",
              acpPreset: preset.id,
              name: preset.label,
              acpCommand: command.trim(),
              acpArgs: args.trim() ? args.trim().split(/\s+/u) : [],
              acpEnv: linesToEnv(envText),
              ...(authMethod ? { acpAuthMethodId: authMethod } : {}),
              enabled: true,
            })
          }
        >
          {tr("启用此 ACP Agent", "Enable ACP Provider")}
        </Button>
      </div>
    </div>
  );
}

function AddProviderDialog({
  kind,
  view,
  busy,
  en,
  onClose,
  onSubmit,
}: {
  kind: "api" | "acp";
  view: UnifiedModelsView;
  busy: boolean;
  en: boolean;
  onClose: () => void;
  onSubmit: (body: AddProviderBody) => Promise<void>;
}) {
  const tr = (zh: string, enText: string) => (en ? enText : zh);
  const [apiPreset, setApiPreset] = useState<ApiPresetId>("custom");
  const [acpPreset, setAcpPreset] = useState<AcpPresetId>("custom");

  const currentApi = view.apiPresets.find((p) => p.id === apiPreset) ?? view.apiPresets[0]!;
  const currentAcp = view.acpPresets.find((p) => p.id === acpPreset) ?? view.acpPresets[0]!;

  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiFormat, setApiFormat] = useState<ApiFormat>("openai");
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState("");
  const [acpCommand, setAcpCommand] = useState("");
  const [acpArgs, setAcpArgs] = useState("");
  const [acpEnvText, setAcpEnvText] = useState("");

  const selectApiPreset = (id: ApiPresetId) => {
    setApiPreset(id);
    const p = view.apiPresets.find((item) => item.id === id);
    if (p) {
      setName(id === "custom" ? "" : p.label);
      setBaseUrl(p.baseUrl);
      setApiFormat(p.apiFormat);
      setModelId(p.defaultModel);
    }
  };

  const selectAcpPreset = (id: AcpPresetId) => {
    setAcpPreset(id);
    const p = view.acpPresets.find((item) => item.id === id);
    if (p) {
      setName(id === "custom" ? "" : p.label);
      setAcpCommand(p.command);
      setAcpArgs(p.args.join(" "));
    }
  };

  const submit = () => {
    if (kind === "api") {
      void onSubmit({
        kind: "api",
        preset: apiPreset,
        name: name.trim() || currentApi.label,
        apiFormat,
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        requiresApiKey: currentApi.requiresApiKey,
        models: modelId.trim() ? [modelId.trim()] : [],
      });
    } else {
      void onSubmit({
        kind: "acp",
        acpPreset,
        name: name.trim() || currentAcp.label,
        acpCommand: acpCommand.trim(),
        acpArgs: acpArgs.trim() ? acpArgs.trim().split(/\s+/u) : [],
        acpEnv: linesToEnv(acpEnvText),
      });
    }
  };

  return (
    <Dialog
      open
      title={kind === "api" ? tr("添加自定义 API / 网关", "Add Custom API Provider") : tr("添加自定义 ACP Agent", "Add Custom ACP Provider")}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {tr("取消", "Cancel")}
          </Button>
          <Button variant="primary" loading={busy} onClick={submit}>
            {kind === "api" ? tr("保存并拉取模型", "Save & fetch models") : tr("保存", "Save")}
          </Button>
        </>
      }
    >
      {kind === "api" ? (
        <div className="um-form-grid">
          <label className="um-field um-field-wide">
            <span>{tr("模板预设", "Template")}</span>
            <Select
              label={tr("模板预设", "Template")}
              value={apiPreset}
              options={view.apiPresets.map((p) => ({ value: p.id, label: p.label }))}
              onChange={(v) => selectApiPreset(v as ApiPresetId)}
            />
          </label>
          <label className="um-field">
            <span>{tr("显示名称", "Name")}</span>
            <Input label={tr("显示名称", "Name")} value={name} placeholder="My Provider" onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="um-field">
            <span>{tr("协议格式", "Format")}</span>
            <Select
              label={tr("协议格式", "Format")}
              value={apiFormat}
              options={[
                { value: "openai", label: "OpenAI Compatible" },
                { value: "anthropic", label: "Anthropic Messages" },
              ]}
              onChange={(v) => setApiFormat(v as ApiFormat)}
            />
          </label>
          <label className="um-field um-field-wide">
            <span>{tr("接口地址 (Base URL)", "Base URL")}</span>
            <Input
              label={tr("接口地址", "Base URL")}
              className="settings-mono"
              value={baseUrl}
              placeholder="https://…/v1"
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </label>
          <label className="um-field um-field-wide">
            <span>API Key</span>
            <Input
              label="API Key"
              secret
              autoComplete="new-password"
              value={apiKey}
              placeholder={currentApi.requiresApiKey ? tr("必填", "Required") : tr("可选", "Optional")}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
          <label className="um-field um-field-wide">
            <span>{tr("初始模型 ID（可选）", "Initial Model ID (optional)")}</span>
            <Input
              label={tr("初始模型 ID", "Initial Model ID")}
              className="settings-mono"
              value={modelId}
              placeholder={tr("留空则自动拉取 /v1/models", "Leave blank to auto-fetch")}
              onChange={(e) => setModelId(e.target.value)}
            />
          </label>
        </div>
      ) : (
        <div className="um-form-grid">
          <label className="um-field um-field-wide">
            <span>{tr("ACP 预设", "ACP Preset")}</span>
            <Select
              label={tr("ACP 预设", "ACP Preset")}
              value={acpPreset}
              options={view.acpPresets.map((p) => ({ value: p.id, label: p.label }))}
              onChange={(v) => selectAcpPreset(v as AcpPresetId)}
            />
          </label>
          <label className="um-field">
            <span>{tr("显示名称", "Name")}</span>
            <Input label={tr("显示名称", "Name")} value={name} placeholder="My ACP Agent" onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="um-field">
            <span>{tr("可执行命令", "Command")}</span>
            <Input
              label={tr("可执行命令", "Command")}
              className="settings-mono"
              value={acpCommand}
              placeholder="codex-acp / agy"
              onChange={(e) => setAcpCommand(e.target.value)}
            />
          </label>
          <label className="um-field um-field-wide">
            <span>{tr("启动参数（空格分隔）", "Args (space-separated)")}</span>
            <Input
              label={tr("启动参数", "Args")}
              className="settings-mono"
              value={acpArgs}
              placeholder="acp"
              onChange={(e) => setAcpArgs(e.target.value)}
            />
          </label>
          <label className="um-field um-field-wide">
            <span>{tr("环境变量（可选，每行 KEY=VALUE）", "Env vars (optional, KEY=VALUE per line)")}</span>
            <textarea
              className="um-textarea"
              rows={2}
              value={acpEnvText}
              placeholder="FOO=bar"
              onChange={(e) => setAcpEnvText(e.target.value)}
            />
          </label>
        </div>
      )}
    </Dialog>
  );
}
