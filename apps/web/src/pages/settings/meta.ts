import type { IconName } from "../../components/icons.js";
import type { MessageKey } from "../../i18n/messages.js";
import { SETTINGS_SECTIONS, type SettingsSection } from "../../lib/route.js";

export interface SettingsNavItem {
  id: SettingsSection;
  label: MessageKey;
  hint: MessageKey;
  icon: IconName;
}

export const SETTINGS_NAV: readonly SettingsNavItem[] = [
  { id: "memory", label: "navMemory", hint: "memorySettingsHint", icon: "book" },
  { id: "account", label: "navAccountDevices", hint: "accountDevicesHint", icon: "user" },
  { id: "model", label: "groupModel", hint: "modelHint", icon: "cpu" },
  { id: "capture", label: "navCapture", hint: "captureMemoryHint", icon: "inbox" },
  { id: "portrait", label: "portrait", hint: "portraitHint", icon: "book-open" },
  { id: "integrations", label: "navIntegrations", hint: "integrationsHint", icon: "plug" },
  { id: "agents", label: "navAgents", hint: "agentsHint", icon: "users" },
  { id: "network", label: "navNetwork", hint: "networkHint", icon: "globe" },
  { id: "appearance", label: "navAppearance", hint: "settingsNow", icon: "palette" },
];

export function settingsNavItem(section: SettingsSection): SettingsNavItem {
  const found = SETTINGS_NAV.find((item) => item.id === section);
  return found ?? SETTINGS_NAV[0]!;
}

export function nextSection(section: SettingsSection, delta: number): SettingsSection {
  const index = SETTINGS_SECTIONS.indexOf(section);
  const count = SETTINGS_SECTIONS.length;
  const next = (index + delta + count) % count;
  return SETTINGS_SECTIONS[next] ?? "account";
}
