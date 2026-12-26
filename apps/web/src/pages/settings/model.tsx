import { useEffect, useRef, useState } from "react";
import type { SharedConfig } from "@you-brain/protocol";

import { BrowserDaemonError } from "../../api/client.js";
import { Button } from "../../components/button.js";
import { Card } from "../../components/card.js";
import { Chip, type ChipTone } from "../../components/chip.js";
import { Input } from "../../components/input.js";
import { Select } from "../../components/select.js";
import { useDaemon } from "../../daemon-context.js";
import type { MessageKey } from "../../i18n/messages.js";
import { providerLabel, providerNeedsKey, LLM_PROVIDER_IDS } from "../../lib/format.js";
import { ProviderTile } from "../../components/tile.js";
import { quotaOptions } from "../panel/quota.js";
import { useQuota } from "../panel/use-quota.js";
import { useQuotaSelection } from "../panel/use-quota-selection.js";
import {
  cliCommand,
  cliProbe,
  isCliProvider,
  providerOptions,
  showStoredKey,
  TEST_RESULT_MS,
  type CliProbe,
} from "./logic.js";
import { ModelSheet, lastModel, rememberModel } from "../mission-models.js";
import { SettingRow } from "./setting-row.js";

const PROBE_TONE: Record<CliProbe, ChipTone> = {
  installed: "success",
  missing: "danger",
  login: "warn",
  unresponsive: "warn",
  later: "neutral",
};

const PROBE_KEY: Record<CliProbe, MessageKey> = {
  installed: "settingsProbeInstalled",
  missing: "settingsProbeMissing",
  login: "settingsProbeLogin",
  unresponsive: "settingsProbeQuiet",
  later: "settingsProbeLater",
};

export function ModelSection({
  draft,
  savedProvider,
  issues,
  apiKey,
  replacingKey,
  stored,
  onDraft,
  onApiKey,
  onReplace,
  onStored,
}: {
  draft: SharedConfig;
  savedProvider: string;
  issues: readonly MessageKey[];
  apiKey: string;
  replacingKey: boolean;
  stored: boolean;
  onDraft: (next: SharedConfig) => void;
  onApiKey: (value: string) => void;
  onReplace: () => void;
  onStored: (provider: string) => void;
}) {
  const { t, language, client, status } = useDaemon();
  const { selected, setChecked } = useQuotaSelection(status?.captures);
  const { quota } = useQuota();
  const quotaChoices = quotaOptions(quota);
  const provider = draft.llm.provider;
  const cli = isCliProvider(provider);
  const magpie = provider === "magpie";
  const probe = cliProbe(provider, savedProvider, status?.warnings ?? []);
  const baseError = issues.includes("invalidBase") ? t("invalidBase") : undefined;
  const [managing, manage] = useState(false);
  const [testing, setTesting] = useState(false);
  const testRevision = useRef(0);
  const [result, setResult] = useState<{ ok: boolean; message: string; at: number } | null>(null);
  /** magpie 网关的模型目录：null = 还在拉；[] = 没拉到（退回手动填写）。 */
  const [gatewayModels, setGatewayModels] = useState<Array<{ id: string; name?: string }> | null>(null);

  useEffect(() => {
    testRevision.current++;
    setResult(null);
    setTesting(false);
  }, [provider, draft.llm.model, draft.llm.baseUrl, apiKey]);

  useEffect(() => {
    if (!result) return;
    const left = TEST_RESULT_MS - (Date.now() - result.at);
    const timer = window.setTimeout(() => setResult(null), Math.max(0, left));
    return () => window.clearTimeout(timer);
  }, [result]);

  useEffect(() => {
    if (!magpie) {
      setGatewayModels(null);
      return;
    }
    // 地址框每敲一个字都会变，稍作合并再拉网关。
    let cancelled = false;
    const timer = window.setTimeout(() => {
      client
        .llmModels({ provider: "magpie", baseUrl: draft.llm.baseUrl })
        .then((view) => {
          if (!cancelled) setGatewayModels(view.models);
        })
        .catch(() => {
          if (!cancelled) setGatewayModels([]);
        });
    }, 500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [magpie, draft.llm.baseUrl, client]);

  const groups = { local: t("settingsGroupLocal"), api: t("providerGroupApi") };
  const options = providerOptions(LLM_PROVIDER_IDS).map((option) => {
    const label = providerLabel(option.value, language);
    return {
      value: option.value,
      label,
      group: groups[option.group],
      icon: <ProviderTile provider={option.value} label={label} size="sm" />,
    };
  });
  const savedChip = showStoredKey(stored, replacingKey, apiKey);
  const keyHint = `${providerNeedsKey(provider) ? t("apiKeyHint") : t("leaveBlank")} ${t("settingsSecretLocal")}`;
  const note = cli
    ? t("settingsCliNote", { command: cliCommand(provider) })
    : magpie
      ? t("settingsMagpieNote")
      : t("settingsApiNote");
  const magpiePicked = magpie && gatewayModels !== null && gatewayModels.length > 0;

  return (
    <Card>
      <SettingRow title={language === "en" ? "Agent models" : "自主任务模型"}
        hint={language === "en" ? "Manage accounts and available models. These settings apply immediately." : "添加账号、测试连接、选择要显示的模型。更改立即生效。"}>
        <Button variant="ghost" onClick={() => manage(true)}>{language === "en" ? "Manage providers" : "管理服务商"}</Button>
      </SettingRow>
      {managing && <div className="missions mp-host">
        <ModelSheet initialManage task={false} choice={lastModel()} update={() => {}} close={() => manage(false)}
          change={value => { rememberModel(value); manage(false); }} />
      </div>}
      <SettingRow title={t("provider")} control="select">
        <span className="settings-provider">
          <Select
            label={t("provider")}
            value={provider}
            options={options}
            onChange={(value) => {
              setResult(null);
              onDraft({
                ...draft,
                llm: { ...draft.llm, provider: value as SharedConfig["llm"]["provider"] },
              });
            }}
          />
        </span>
      </SettingRow>
      <div className="settings-note">
        <p>{note}</p>
        {probe ? (
          <Chip tone={PROBE_TONE[probe]} dot>
            {t(PROBE_KEY[probe])}
          </Chip>
        ) : null}
      </div>
      <SettingRow
        title={t("model")}
        {...(cli ? { hint: t("modelBlankHint") } : magpie && !magpiePicked ? { hint: t("magpieModelHint") } : {})}
      >
        {magpiePicked ? (
          <Select
            label={t("model")}
            value={draft.llm.model}
            placeholder={t("magpieModelPlaceholder")}
            options={[
              // 手填过而网关列表里没有的 id 也要能继续选着。
              ...(draft.llm.model.trim() !== "" && !gatewayModels.some((model) => model.id === draft.llm.model)
                ? [{ value: draft.llm.model, label: draft.llm.model }]
                : []),
              ...gatewayModels.map((model) => ({ value: model.id, label: model.name ?? model.id })),
            ]}
            onChange={(value) => onDraft({ ...draft, llm: { ...draft.llm, model: value } })}
          />
        ) : (
          <Input
            label={t("model")}
            value={draft.llm.model}
            spellCheck={false}
            onChange={(event) => onDraft({ ...draft, llm: { ...draft.llm, model: event.target.value } })}
          />
        )}
      </SettingRow>
      {cli ? null : (
        <>
          <SettingRow title={t("baseUrl")} hint={t("baseUrlHint")}>
            <Input
              label={t("baseUrl")}
              className="settings-mono"
              value={draft.llm.baseUrl}
              spellCheck={false}
              placeholder="https://"
              {...(baseError ? { error: baseError } : {})}
              onChange={(event) => onDraft({ ...draft, llm: { ...draft.llm, baseUrl: event.target.value } })}
            />
          </SettingRow>
          <SettingRow title={t("apiKey")} hint={keyHint}>
            {savedChip ? (
              <span className="settings-saved">
                <Chip tone="success">{t("saved")}</Chip>
                <button type="button" className="settings-textlink" onClick={onReplace}>
                  {t("settingsReplace")}
                </button>
              </span>
            ) : (
              <Input
                label={t("apiKey")}
                secret
                value={apiKey}
                autoComplete="new-password"
                spellCheck={false}
                onChange={(event) => onApiKey(event.target.value)}
              />
            )}
          </SettingRow>
        </>
      )}
      <SettingRow title={t("settingsQuotaDisplay")} control="wide">
        <span className="settings-quota-options" role="group" aria-label={t("settingsQuotaDisplay")}>
          {quotaChoices.length === 0 ? <span>{t("settingsQuotaEmpty")}</span> : null}
          {quotaChoices.map(({ agent, label }) => (
            <label key={agent}>
              <input type="checkbox" checked={selected.has(agent)} onChange={(event) => setChecked(agent, event.target.checked)} />
              {label}
            </label>
          ))}
        </span>
      </SettingRow>
      <div className="settings-actions" aria-live="polite">
        <Button
          loading={testing}
          onClick={() => {
            const revision = ++testRevision.current;
            setTesting(true);
            setResult(null);
            void client
              .testLlm({ provider, model: draft.llm.model, baseUrl: draft.llm.baseUrl })
              .then((response) => {
                if (revision !== testRevision.current) return;
                const ok = response.ok;
                setResult({ ok, message: response.message || (ok ? t("testOk") : t("testFailed")), at: Date.now() });
                if (ok && !cli && apiKey.trim() === "") onStored(provider);
              })
              .catch((caught: unknown) => {
                if (revision !== testRevision.current) return;
                const message = caught instanceof BrowserDaemonError ? caught.message : t("testFailed");
                setResult({ ok: false, message, at: Date.now() });
              })
              .finally(() => { if (revision === testRevision.current) setTesting(false); });
          }}
        >
          {t("testConnection")}
        </Button>
        {result ? (
          <>
            <Chip tone={result.ok ? "success" : "danger"} dot>
              {result.ok ? t("testOk") : t("testFailed")}
            </Chip>
            <span className={result.ok ? "settings-inline-ok" : "settings-inline-bad"}>{result.message}</span>
          </>
        ) : (
          <span className="settings-quiet">{t("testHint")}</span>
        )}
      </div>
    </Card>
  );
}
