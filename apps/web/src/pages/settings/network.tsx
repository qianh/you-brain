import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ProxyConnectionView,
  ProxyMode,
  ProxyOverviewResponse,
  ProxyRuleKind,
  ProxyRuleOutbound,
} from "@you-brain/core/http/types.js";

import { Button } from "../../components/button.js";
import { Card, Section } from "../../components/card.js";
import { Icon } from "../../components/icons.js";
import { Row } from "../../components/row.js";
import { useToast } from "../../components/toast.js";
import { useDaemon } from "../../daemon-context.js";

function formatEngineLabel(overview: ProxyOverviewResponse): string {
  const { status } = overview;
  if (!status.running) return "已停止";
  if (status.engine === "u-brain-helper") return "U-Brain 内置 TUN";
  if (status.engine === "u-brain") return "U-Brain 系统代理";
  if (status.engine === "external") return status.externalSfmConnected ? "外部 SFM 运行中" : "外部 sing-box 运行中";
  return "已停止";
}

function delayTone(delay: number | null | undefined): string {
  if (delay === null || delay === undefined) return "var(--text-3)";
  if (delay < 150) return "var(--success-text)";
  if (delay < 400) return "var(--warn-text)";
  return "var(--danger-text)";
}

export function NetworkSection() {
  const { client } = useDaemon();
  const { push } = useToast();

  const [overview, setOverview] = useState<ProxyOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState<string>("proxy");
  const [delays, setDelays] = useState<Record<string, number | null>>({});

  // Subscriptions & manual nodes form
  const [subName, setSubName] = useState("");
  const [subUrl, setSubUrl] = useState("");
  const [manualLinks, setManualLinks] = useState("");

  // Custom rule form
  const [ruleKind, setRuleKind] = useState<ProxyRuleKind>("ip_cidr");
  const [ruleValue, setRuleValue] = useState("");
  const [ruleOutbound, setRuleOutbound] = useState<ProxyRuleOutbound>("direct");
  const [ruleNote, setRuleNote] = useState("");

  // Live connections
  const [showConnections, setShowConnections] = useState(false);
  const [connections, setConnections] = useState<ProxyConnectionView[]>([]);
  const [connFilter, setConnFilter] = useState("");

  const refresh = useCallback(async () => {
    try {
      const data = await client.proxyOverview();
      setOverview(data);
      const nextDelays: Record<string, number | null> = {};
      for (const g of data.groups) {
        for (const [k, v] of Object.entries(g.delays)) {
          if (v !== null) nextDelays[k] = v;
        }
      }
      setDelays((prev) => ({ ...prev, ...nextDelays }));
      if (data.groups.length > 0 && !data.groups.some((g) => g.name === activeGroup)) {
        setActiveGroup(data.groups[0]!.name);
      }
    } catch (err) {
      push({ message: err instanceof Error ? err.message : "加载代理状态失败", tone: "danger" });
    } finally {
      setLoading(false);
    }
  }, [client, push, activeGroup]);

  const refreshConnections = useCallback(async () => {
    try {
      const res = await client.proxyConnections();
      setConnections(res.connections);
    } catch {
      setConnections([]);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!showConnections) return;
    void refreshConnections();
    const timer = setInterval(() => void refreshConnections(), 3_000);
    return () => clearInterval(timer);
  }, [showConnections, refreshConnections]);

  async function runAction(key: string, fn: () => Promise<void>, okMsg?: string) {
    setBusyAction(key);
    try {
      await fn();
      if (okMsg) push({ message: okMsg, tone: "success" });
      await refresh();
    } catch (err) {
      push({ message: err instanceof Error ? err.message : String(err), tone: "danger" });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleMode(mode: ProxyMode, stopExternalSfm = false) {
    const label = mode === "off" ? "已停止代理" : mode === "tun" ? "已切换为 TUN 透明代理" : "已切换为系统代理";
    await runAction(
      `mode:${mode}`,
      async () => {
        await client.proxySetMode(mode, { stopExternalSfm });
      },
      label,
    );
  }

  async function handleTestGroup(group: string) {
    setBusyAction(`delay:${group}`);
    try {
      const res = await client.proxyTestGroupDelay(group);
      setDelays((prev) => ({ ...prev, ...res.delays }));
      push({ message: `已完成「${group}」延迟测试`, tone: "success" });
    } catch (err) {
      push({ message: err instanceof Error ? err.message : "测速失败", tone: "danger" });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTestNode(name: string) {
    setBusyAction(`node:${name}`);
    try {
      const res = await client.proxyTestDelay(name);
      setDelays((prev) => ({ ...prev, [name]: res.delay }));
    } catch (err) {
      push({ message: err instanceof Error ? err.message : "节点测速失败", tone: "danger" });
    } finally {
      setBusyAction(null);
    }
  }

  const currentGroup = useMemo(
    () => overview?.groups.find((g) => g.name === activeGroup) ?? overview?.groups[0] ?? null,
    [overview, activeGroup],
  );

  const filteredConnections = useMemo(() => {
    const q = connFilter.trim().toLowerCase();
    if (!q) return connections;
    return connections.filter(
      (c) =>
        c.host.toLowerCase().includes(q) ||
        c.destinationIP.toLowerCase().includes(q) ||
        c.rule.toLowerCase().includes(q) ||
        c.chains.join(" ").toLowerCase().includes(q),
    );
  }, [connections, connFilter]);

  if (loading || !overview) {
    return (
      <div className="settings-stack">
        <Card>
          <div style={{ padding: "18px 20px", color: "var(--text-2)", fontSize: 13 }}>正在读取网络与代理状态…</div>
        </Card>
      </div>
    );
  }

  const { status } = overview;
  const inputStyle: React.CSSProperties = {
    padding: "7px 10px",
    borderRadius: 8,
    border: "1px solid var(--border-strong)",
    background: "var(--surface)",
    color: "var(--text)",
    fontSize: 13,
  };

  return (
    <div className="settings-stack">
      {/* 1. 引擎状态与模式 */}
      <Section id="network-engine" title="代理引擎与接管">
        <Card>
          <Row
            icon={<Icon name="globe" size={18} />}
            title={formatEngineLabel(overview)}
            subtitle={
              status.version
                ? `内核 ${status.version} · 当前出口 ${status.activeNode ?? "—"} · 混合端口 ${status.mixedPort} · 节点 ${status.nodeCount} 个`
                : status.binaryPath
                  ? `内核已就绪（${status.nodeCount} 个节点）`
                  : "未检测到 sing-box 内核"
            }
            trailing={
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                <Button
                  variant={status.mode === "off" && !status.running ? "primary" : "ghost"}
                  disabled={busyAction !== null}
                  loading={busyAction === "mode:off"}
                  onClick={() => void handleMode("off")}
                >
                  关闭
                </Button>
                <Button
                  variant={status.engine === "u-brain" && status.mode === "system" ? "primary" : "ghost"}
                  disabled={busyAction !== null}
                  loading={busyAction === "mode:system"}
                  onClick={() => void handleMode("system")}
                >
                  系统代理
                </Button>
                <Button
                  variant={status.engine === "u-brain-helper" && status.mode === "tun" ? "primary" : "ghost"}
                  disabled={busyAction !== null}
                  loading={busyAction === "mode:tun"}
                  onClick={() => void handleMode("tun")}
                >
                  TUN 透明代理
                </Button>
                {status.running && status.engine !== "external" ? (
                  <Button
                    variant="ghost"
                    disabled={busyAction !== null}
                    loading={busyAction === "reload"}
                    onClick={() => void runAction("reload", async () => { await client.proxyReload(); }, "配置已重载")}
                  >
                    重载
                  </Button>
                ) : null}
              </div>
            }
          />

          {status.canImportLegacy ? (
            <Row
              icon={<Icon name="download" size={16} />}
              title="检测到现有 ~/.config/sing-box 配置"
              subtitle="可一键导入 template.json、订阅列表、手动节点与直连规则，并保留 Tailscale ts-ep 登录态。"
              trailing={
                <Button
                  variant="primary"
                  disabled={busyAction !== null}
                  loading={busyAction === "import-legacy"}
                  onClick={() =>
                    void runAction(
                      "import-legacy",
                      async () => {
                        const res = await client.proxyImportLegacy();
                        push({
                          message: `已导入：订阅 ${res.importedSubscriptions}、手动节点 ${res.importedManualNodes}、节点 ${res.importedExistingNodes}、规则 ${res.importedRules}`,
                          tone: "success",
                        });
                      },
                    )
                  }
                >
                  一键导入
                </Button>
              }
            />
          ) : null}

          {!status.helperInstalled ? (
            <Row
              icon={<Icon name="shield" size={16} />}
              title="TUN 网络守护未安装"
              subtitle="开启全机 TUN 透明代理（彻底替代 SFM）需一次性授权安装轻量 LaunchDaemon（ai.you-brain.proxy-helper），之后升级 U-Brain 无需再授权。"
              trailing={
                <Button
                  variant="primary"
                  disabled={busyAction !== null}
                  loading={busyAction === "install-helper"}
                  onClick={() =>
                    void runAction(
                      "install-helper",
                      async () => {
                        await client.proxyInstallHelper();
                      },
                      "已安装并启动 TUN 网络守护",
                    )
                  }
                >
                  授权安装网络守护
                </Button>
              }
            />
          ) : null}

          {status.externalSfmConnected ? (
            <Row
              icon={<Icon name="alert" size={16} />}
              title="检测到独立 SFM 正在运行"
              subtitle="可一键断开独立 SFM 并无缝切由 U-Brain 内置 TUN 接管；验证稳定后即可卸载 SFM。"
              trailing={
                <Button
                  variant="primary"
                  disabled={busyAction !== null || !status.helperInstalled}
                  loading={busyAction === "mode:tun"}
                  onClick={() => void handleMode("tun", true)}
                >
                  断开 SFM 并由 U-Brain 接管
                </Button>
              }
            />
          ) : null}

          {status.lastError ? (
            <div
              style={{
                padding: "10px 16px",
                fontSize: 12,
                color: "var(--danger-text)",
                background: "var(--danger-soft)",
                borderTop: "1px solid var(--border)",
              }}
            >
              最近错误：{status.lastError}
            </div>
          ) : null}
        </Card>
      </Section>

      {/* 2. 节点选择与测速 */}
      <Section id="network-nodes" title="节点切换与延迟测速">
        <Card>
          {overview.groups.length === 0 ? (
            <div style={{ padding: "16px 18px", fontSize: 13, color: "var(--text-2)" }}>
              代理引擎未运行或尚未加载节点；先导入配置/同步订阅并开启代理即可切换节点与测速。
            </div>
          ) : (
            <div style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {overview.groups.map((g) => (
                    <Button
                      key={g.name}
                      variant={currentGroup?.name === g.name ? "primary" : "ghost"}
                      onClick={() => setActiveGroup(g.name)}
                    >
                      {g.name} ({g.all.length})
                    </Button>
                  ))}
                </div>
                {currentGroup ? (
                  <Button
                    variant="ghost"
                    disabled={busyAction !== null}
                    loading={busyAction === `delay:${currentGroup.name}`}
                    onClick={() => void handleTestGroup(currentGroup.name)}
                  >
                    全部测速
                  </Button>
                ) : null}
              </div>

              {currentGroup ? (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))",
                    gap: 8,
                  }}
                >
                  {currentGroup.all.map((member) => {
                    const selected = currentGroup.now === member;
                    const ms = delays[member] ?? currentGroup.delays[member] ?? null;
                    return (
                      <div
                        key={member}
                        onClick={() => {
                          if (busyAction !== null || selected) return;
                          void runAction(
                            `select:${member}`,
                            async () => {
                              await client.proxySelectNode(currentGroup.name, member);
                            },
                            `已切换 ${currentGroup.name} → ${member}`,
                          );
                        }}
                        style={{
                          cursor: selected ? "default" : "pointer",
                          padding: "10px 12px",
                          borderRadius: 10,
                          border: selected ? "1.5px solid var(--accent)" : "1px solid var(--border)",
                          background: selected ? "var(--accent-soft)" : "var(--surface)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: 13,
                              fontWeight: selected ? 600 : 500,
                              color: "var(--text)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={member}
                          >
                            {member}
                          </div>
                          <div style={{ fontSize: 11, color: delayTone(ms), marginTop: 2 }}>
                            {ms !== null ? `${ms} ms` : selected ? "当前选中" : "未测速"}
                          </div>
                        </div>
                        <button
                          type="button"
                          title="测试延迟"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleTestNode(member);
                          }}
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "var(--text-3)",
                            cursor: "pointer",
                            padding: 4,
                            flexShrink: 0,
                          }}
                        >
                          <Icon name="activity" size={14} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          )}
        </Card>
      </Section>

      {/* 3. 订阅与手动节点 */}
      <Section id="network-subs" title="订阅与手动节点">
        <Card>
          <div style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input
                type="text"
                placeholder="订阅名称（可选）"
                value={subName}
                onChange={(e) => setSubName(e.target.value)}
                style={{ ...inputStyle, width: 150 }}
              />
              <input
                type="url"
                placeholder="https://... 订阅地址"
                value={subUrl}
                onChange={(e) => setSubUrl(e.target.value)}
                style={{ ...inputStyle, flex: 1, minWidth: 220 }}
              />
              <Button
                variant="primary"
                disabled={busyAction !== null || !subUrl.trim()}
                loading={busyAction === "add-sub"}
                onClick={() =>
                  void runAction(
                    "add-sub",
                    async () => {
                      await client.proxyAddSubscription({
                        url: subUrl.trim(),
                        ...(subName.trim() ? { name: subName.trim() } : {}),
                      });
                      setSubName("");
                      setSubUrl("");
                    },
                    "已添加订阅",
                  )
                }
              >
                添加订阅
              </Button>
              <Button
                variant="ghost"
                disabled={busyAction !== null || overview.subscriptions.length === 0}
                loading={busyAction === "sync-subs"}
                onClick={() =>
                  void runAction("sync-subs", async () => {
                    const res = await client.proxySyncSubscriptions();
                    push({
                      message: `同步完成：${res.okSubs}/${res.totalSubs} 成功，共 ${res.totalNodes} 个节点${res.reloaded ? "（已热重载）" : ""}`,
                      tone: res.errors.length > 0 ? "danger" : "success",
                    });
                  })
                }
              >
                立即同步订阅
              </Button>
            </div>

            {overview.subscriptions.map((sub) => (
              <Row
                key={sub.id}
                icon={<Icon name="link" size={15} />}
                title={sub.name}
                subtitle={`${sub.urlMasked} · 节点 ${sub.nodeCount} 个${sub.lastError ? ` · 错误：${sub.lastError}` : ""}`}
                trailing={
                  <Button
                    variant="ghost"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction(
                        `del-sub:${sub.id}`,
                        async () => {
                          await client.proxyRemoveSubscription(sub.id);
                        },
                        "已删除订阅",
                      )
                    }
                  >
                    删除
                  </Button>
                }
              />
            ))}

            <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-2)" }}>
                手动节点链接（支持 vless / hy2 / trojan / ss / vmess / tuic，一行一条或 Base64）
              </div>
              <textarea
                rows={2}
                placeholder="粘贴节点分享链接…"
                value={manualLinks}
                onChange={(e) => setManualLinks(e.target.value)}
                style={{ ...inputStyle, width: "100%", fontFamily: "monospace", resize: "vertical" }}
              />
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <Button
                  variant="ghost"
                  disabled={busyAction !== null || !manualLinks.trim()}
                  loading={busyAction === "add-manual"}
                  onClick={() =>
                    void runAction("add-manual", async () => {
                      const res = await client.proxyAddManualLinks(manualLinks);
                      setManualLinks("");
                      push({ message: `已添加 ${res.added} 个手动节点`, tone: "success" });
                    })
                  }
                >
                  解析并加入手动节点
                </Button>
              </div>
              {overview.manualNodes.map((node) => (
                <Row
                  key={node.tag}
                  icon={<Icon name="server" size={15} />}
                  title={node.tag}
                  subtitle={`${node.type} · ${node.serverMasked}${node.serverPort ? `:${node.serverPort}` : ""}`}
                  trailing={
                    <Button
                      variant="ghost"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runAction(
                          `del-manual:${node.tag}`,
                          async () => {
                            await client.proxyRemoveManualNode(node.tag);
                          },
                          `已删除节点 ${node.tag}`,
                        )
                      }
                    >
                      删除
                    </Button>
                  }
                />
              ))}
            </div>
          </div>
        </Card>
      </Section>

      {/* 4. 自定义分流规则 */}
      <Section id="network-rules" title="自定义分流规则">
        <Card>
          <div style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <select
                value={ruleKind}
                onChange={(e) => setRuleKind(e.target.value as ProxyRuleKind)}
                style={inputStyle}
              >
                <option value="ip_cidr">IP CIDR</option>
                <option value="domain_suffix">域名后缀</option>
                <option value="domain">完整域名</option>
                <option value="domain_keyword">域名关键词</option>
              </select>
              <input
                type="text"
                placeholder="如 8.133.x.209/32 或 example.com"
                value={ruleValue}
                onChange={(e) => setRuleValue(e.target.value)}
                style={{ ...inputStyle, flex: 1, minWidth: 180 }}
              />
              <select
                value={ruleOutbound}
                onChange={(e) => setRuleOutbound(e.target.value as ProxyRuleOutbound)}
                style={inputStyle}
              >
                <option value="direct">直连 (direct)</option>
                <option value="proxy">代理 (proxy)</option>
                <option value="reject">拦截 (reject)</option>
              </select>
              <input
                type="text"
                placeholder="备注（可选）"
                value={ruleNote}
                onChange={(e) => setRuleNote(e.target.value)}
                style={{ ...inputStyle, width: 130 }}
              />
              <Button
                variant="primary"
                disabled={busyAction !== null || !ruleValue.trim()}
                loading={busyAction === "add-rule"}
                onClick={() =>
                  void runAction(
                    "add-rule",
                    async () => {
                      await client.proxyAddRule({
                        kind: ruleKind,
                        value: ruleValue.trim(),
                        outbound: ruleOutbound,
                        ...(ruleNote.trim() ? { note: ruleNote.trim() } : {}),
                      });
                      setRuleValue("");
                      setRuleNote("");
                    },
                    "已新增分流规则",
                  )
                }
              >
                添加规则
              </Button>
            </div>

            {overview.rules.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-3)" }}>暂无自定义规则（内置已含 Tailscale ts-ep、私网与 CN 直连规则）。</div>
            ) : (
              overview.rules.map((rule) => (
                <Row
                  key={rule.id}
                  icon={<Icon name="sliders" size={15} />}
                  title={`${rule.kind}: ${rule.value}`}
                  subtitle={`策略：${rule.outbound}${rule.note ? ` · ${rule.note}` : ""}`}
                  trailing={
                    <Button
                      variant="ghost"
                      disabled={busyAction !== null}
                      onClick={() =>
                        void runAction(
                          `del-rule:${rule.id}`,
                          async () => {
                            await client.proxyRemoveRule(rule.id);
                          },
                          "已删除规则",
                        )
                      }
                    >
                      删除
                    </Button>
                  }
                />
              ))
            )}
          </div>
        </Card>
      </Section>

      {/* 5. 实时连接与命中规则 */}
      <Section id="network-connections" title="实时连接与命中规则">
        <Card>
          <Row
            icon={<Icon name="activity" size={16} />}
            title={showConnections ? `活跃连接（${filteredConnections.length}）` : "查看活跃连接与路由命中"}
            subtitle="排查某条流量是否命中 direct / proxy / ts-ep 规则。"
            trailing={
              <div style={{ display: "flex", gap: 6 }}>
                <Button variant="ghost" onClick={() => setShowConnections((v) => !v)}>
                  {showConnections ? "收起" : "展开"}
                </Button>
                {showConnections && status.running ? (
                  <Button
                    variant="danger"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction(
                        "close-all-conn",
                        async () => {
                          await client.proxyCloseAllConnections();
                          await refreshConnections();
                        },
                        "已断开全部活跃连接",
                      )
                    }
                  >
                    全部断开
                  </Button>
                ) : null}
              </div>
            }
          />
          {showConnections ? (
            <div style={{ padding: "0 16px 14px", display: "flex", flexDirection: "column", gap: 8 }}>
              <input
                type="text"
                placeholder="按域名、IP、规则或出口链筛选…"
                value={connFilter}
                onChange={(e) => setConnFilter(e.target.value)}
                style={{ ...inputStyle, width: "100%" }}
              />
              <div style={{ maxHeight: 280, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
                {filteredConnections.length === 0 ? (
                  <div style={{ fontSize: 12, color: "var(--text-3)", padding: "8px 0" }}>无匹配连接</div>
                ) : (
                  filteredConnections.slice(0, 80).map((c) => (
                    <div
                      key={c.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "7px 10px",
                        borderRadius: 8,
                        background: "var(--surface-2)",
                        fontSize: 12,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 500, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          [{c.network.toUpperCase()}] {c.host || c.destinationIP}:{c.destinationPort}
                        </div>
                        <div style={{ color: "var(--text-2)", marginTop: 2 }}>
                          出口：{c.chains.join(" → ") || "—"} · 规则：{c.rule || "final"}
                        </div>
                      </div>
                      <Button
                        variant="ghost"
                        onClick={() =>
                          void runAction(`close-conn:${c.id}`, async () => {
                            await client.proxyCloseConnection(c.id);
                            await refreshConnections();
                          })
                        }
                      >
                        断开
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : null}
        </Card>
      </Section>
    </div>
  );
}
