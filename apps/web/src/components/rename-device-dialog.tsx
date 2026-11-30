import { useState } from "react";
import type { DispatchDevicesResponse } from "@you-brain/core/http/types.js";

import { useDaemon } from "../daemon-context.js";
import { Button } from "./button.js";
import { Dialog } from "./dialog.js";
import { Input } from "./input.js";
import { useToast } from "./toast.js";

export const DEVICE_NAME_MAX = 40;

export interface RenameDeviceTarget {
  deviceId: string;
  name: string;
}

/** 只在有改名目标时挂载（需要 ToastProvider）。改设备的统一名称：存中转并广播，所有设备（含手机、Telegram 推送）显示同一个名字。 */
export function RenameDeviceDialog({
  target,
  onClose,
  onRenamed,
}: {
  target: RenameDeviceTarget;
  onClose: () => void;
  onRenamed?: (devices: DispatchDevicesResponse) => void;
}) {
  const { client, t } = useDaemon();
  const { push } = useToast();
  const [draft, setDraft] = useState(target.name);
  const [busy, setBusy] = useState(false);

  const supported = typeof client.dispatchRenameDevice === "function";

  async function submit(): Promise<void> {
    if (busy || !client.dispatchRenameDevice) return;
    const name = draft.replace(/\s+/gu, " ").trim();
    if (name === target.name) {
      onClose();
      return;
    }
    setBusy(true);
    try {
      const next = await client.dispatchRenameDevice({ deviceId: target.deviceId, name });
      const saved = next.devices.find((device) => device.id === target.deviceId)?.name ?? name;
      onRenamed?.(next);
      push({ message: t("deviceRenameOk", { name: saved }), tone: "success" });
      onClose();
    } catch (caught) {
      const reason = caught instanceof Error && caught.message.trim() !== "" ? caught.message : "";
      push({ message: reason ? t("deviceRenameFailed", { reason }) : t("deviceRenameUnsupported"), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t("deviceRenameTitle", { name: target.name })}
      description={t("deviceRenameDescription")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" loading={busy} disabled={!supported} onClick={() => void submit()}>
            {t("deviceRenameSave")}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Input
          label={t("deviceRenameLabel")}
          value={draft}
          maxLength={DEVICE_NAME_MAX}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
        />
      </form>
    </Dialog>
  );
}
