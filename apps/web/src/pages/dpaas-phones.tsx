import { useEffect, useState } from "react";
import type { DispatchPolicyResponse } from "@you-brain/core/http/types.js";
import { Button } from "../components/button.js";
import { Dialog } from "../components/dialog.js";
import { Toggle } from "../components/toggle.js";
import { useDaemon } from "../daemon-context.js";

export function DpaasPhones({ close }: { close: () => void }) {
  const { client, t } = useDaemon();
  const [data, setData] = useState<DispatchPolicyResponse>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!client.dispatchPolicy) { setError(t("actionFailed")); return; }
    let active = true;
    void client.dispatchPolicy().then(result => { if (active) setData(result); },
      () => { if (active) setError(t("actionFailed")); });
    return () => { active = false; };
  }, [client, t]);
  const grants = data?.policy.dpaasPhones ?? [];
  const phones = new Map(grants.map(p => [p.deviceId, p]));
  for (const p of data?.knownSenders ?? []) {
    if (p.deviceId.startsWith("android-") && p.enrolled && p.publicKey) {
      phones.set(p.deviceId, { deviceId: p.deviceId, name: p.name, publicKey: p.publicKey });
    }
  }
  async function change(id: string, allow: boolean, key = phones.get(id)!.publicKey) {
    if (!client.updateDispatchPolicy || saving) return;
    setSaving(true);
    setError("");
    try {
      setData(await client.updateDispatchPolicy({ phoneAccess: { deviceId: id, publicKey: key, allow } }));
    } catch (e) { setError(e instanceof Error ? e.message : t("actionFailed")); }
    finally { setSaving(false); }
  }
  return <Dialog open title={t("dpaasPhones")} description={t("dpaasPhonesHelp")} onClose={close}
    footer={<Button onClick={close}>{t("dismiss")}</Button>}>
    {error && <p role="alert">{error}</p>}
    {data && <p>{t("dpaasPhoneView")}</p>}
    {data && !phones.size && <p>{t("dpaasNoPhones")}</p>}
    {[...phones.values()].map(p => {
      const grant = grants.find(g => g.deviceId === p.deviceId);
      const enabled = grant?.publicKey === p.publicKey;
      return <div key={p.deviceId} className="dpaas-phone">
        <span>{p.name}<br/><code>{p.deviceId}</code>{grant && !enabled && <><br/>{t("dpaasPhoneChanged")}
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => void change(p.deviceId, false, grant.publicKey)}>
            {t("dpaasRevokePrevious")}
          </Button></>}</span>
        <Toggle label={p.name} checked={enabled} disabled={saving || (!enabled && !data?.policy.viewT3)}
          onChange={allow => void change(p.deviceId, allow)} />
      </div>;
    })}
  </Dialog>;
}
