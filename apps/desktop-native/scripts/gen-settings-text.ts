/**
 * 把网页设置页用到的中英文文案生成到 `src/settings/text.rs`（键名和网页一致）。
 * 网页改了文案后重新运行：`bun apps/desktop-native/scripts/gen-settings-text.ts`。
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { en, zh } from "../../web/src/i18n/messages.ts";
import { zh as settingsZh } from "../../web/src/i18n/pages/settings.ts";
import { zh as topicsZh } from "../../web/src/i18n/pages/topics.ts";

/** 设置页模块里的全部文案，再加上来自公共文案的这些键。 */
const EXTRA = [
  "settingsLead", "navMemory", "groupModel", "portrait", "settings", "themeLabel", "themeSystem", "themeLight", "themeDark", "themeDopamine",
  "themeAurora", "themeObsidian", "themeCeladon", "themeSandstone",
  "themeSubSystem", "themeSubLight", "themeSubDark", "themeSubDopamine", "themeSubAurora", "themeSubObsidian", "themeSubCeladon", "themeSubSandstone",
  "themeQuickSwitch", "themeHint",
  "language", "languageZh", "languageEn", "fieldError", "actionFailed", "retry", "cancel", "reload", "loading",
  "memorySettingsHint", "accountDevicesHint", "modelHint", "captureMemoryHint", "portraitHint", "integrationsHint",
];

/** 账号与设备分区用到的公共文案（网页 `account.tsx`、`devices.tsx`、`devices/*`）。 */
const COMMON =
  /^(devices|device[A-Z]|role[A-Z]|dispatchDevice|dispatchTrust|dispatchPolicySaveFailed|kind[A-Z]|platform[A-Z]|cap[A-Z]|login[A-Z]|switch[A-Z]|signOut|signIn|drive[A-Z]|account[A-Z]|notSignedIn|signedInAs|thisDevice|mainBadge|lastActive|emptyDevices|undo$)/u;
const common = Object.keys(zh).filter((key) => COMMON.test(key));

/** 模型分区（`model.tsx`）和保存条、离开确认用到的公共文案。 */
const MODEL = [
  "provider", "model", "baseUrl", "baseUrlHint", "apiKey", "apiKeyHint", "leaveBlank", "saved", "testConnection", "testOk", "testFailed", "testHint",
  "invalidBase", "invalidLimit", "invalidTime", "providerGroupApi", "magpieModelHint", "magpieModelPlaceholder", "modelBlankHint", "settingsDirty", "settingsRevert", "settingsSave", "settingsSaved",
  "settingsDiscardTitle", "settingsDiscardBody", "settingsDiscard", "settingsStay", "settingsLoadTitle", "settingsLoadBody",
];

/** 采集与记忆分区（`capture.tsx`）用到的公共文案。 */
const CAPTURE = [
  "groupCapture", "remindersHint", "activeLimit", "topicsHint", "consolidationOn", "consolidationTime", "consolidation", "consolidationNever",
  "notifications", "enabled", "disabledLabel", "statusCapturedCount",
];

/** 接入分区（`integrations.tsx`、`telegram.tsx`、`dispatch.tsx`、`notion.tsx`、`search-key.tsx`）用到的公共文案。 */
const INTEGRATIONS =
  /^(codingPortrait$|telegram|dispatch(Policy|Title|NotEnrolled|Disconnected|LoadError)|knowledge(Notion|Token|Connection|Sync|Share)|search(Key|Enabled|Need|Fallback|Active|Hint|Title))/u;
const integrations = Object.keys(zh).filter((key) => INTEGRATIONS.test(key));

/** 画像分区（`portrait.tsx`、`portrait/`）：页面文案整段进来，另加通用的重试和加载失败。 */
const PORTRAIT = /^(portrait|proposal|probe|correction)/u;
const portrait = [...Object.keys(zh).filter((key) => PORTRAIT.test(key)), "retry", "loadFailed"];

/** 今日页（`today.tsx`、`today/`、`session-row.tsx`）：页面文案整段进来，加上用到的公共词。 */
const TODAY_EXTRA = [
  "byTime", "byTopic", "conclusions", "conversation", "driveChecking", "driveDown", "driveOk", "driveSignedOut", "navMemory", "navToday",
  "neverSynced", "noDrive", "noSummary", "openDrive", "panelGuideCapture", "panelGuideDone", "panelGuideDrive", "panelGuideModel",
  "reminders", "searchPlaceholder", "showLess", "showMoreCount", "statusOfflineBody", "statusOfflineTitle", "statusReconnect", "today",
  "todos", "topicsBook", "unassigned",
  "actionFailed", "digestConclusions", "digestContinue", "digestDecided", "digestDetailLoading", "digestDetailUnavailable", "digestFollow", "digestHideConclusions",
  "digestRecentTodos", "digestTitle", "digestTodos", "digestTodosUnavailable", "digestViewConclusions", "popupTodoReplyNote", "reminderAddedTodo",
  "reminderAddTodo", "reminderDetail", "reminderDetailHide", "reminderDone", "reminderIgnore", "reminderIgnoreRead", "reminderKindRecall", "reminderMute",
  "reminderReactivate", "reminderReplyLabel", "reminderSnooze", "reminderSnoozeNextWeek", "reminderSnoozeThreeDays", "reminderSnoozeTomorrow", "reminderViewSource",
];
const todayKeys = [...Object.keys(zh).filter((key) => /^today[A-Z]/u.test(key)), ...TODAY_EXTRA];

/** 话题页：页面模块里的全部文案，加上来自公共文案的这些键。 */
const TOPICS_COMMON = [
  "aliases", "byAuto", "byUser", "conclusions", "conversation", "groupLabel", "historyNote", "nextStep", "noConclusions", "noDrive", "noSessions", "noSummary",
  "noTodos", "openDrive", "openTodoCount", "searchTopics", "showLess", "showMore", "statusPage", "summary", "supersededHide", "supersededShow", "supersededTag",
  "todoDropped", "todos", "addConclusion", "conclusionPlaceholder", "sessionForConclusion", "conclusionNeedSession", "chooseTopic", "newTopic", "existingTopic", "topicName", "topicPage", "topicPageDay", "topicPageLess", "topicPageMore", "userLocked", "zoneActive", "zoneHistory", "navToday", "topicsBook",
];
const topicKeys = [...Object.keys(topicsZh), ...TOPICS_COMMON];

/** 状态页（`status.tsx`、`status/`）：页面文案整段进来，加上用到的公共词。 */
const STATUS_EXTRA = [
  "statPending", "lastSync", "neverSynced", "reload", "cmdSync", "refreshFailed", "syncFailed", "syncStarted", "loginStarted", "actionFailed", "retry",
  "consolidationStale", "errorLog", "noneYet", "notReady", "ready", "documents", "searchIndex", "groupRefine", "driveOk", "driveDown", "driveSignedOutLine",
  "driveCheckingLine", "emptyCaptures", "capturedNever", "outboxLine", "outboxSessionLine", "disabledLabel", "consolidationNever",
];
const statusKeys = [...Object.keys(zh).filter((key) => /^status[A-Z]/u.test(key)), ...STATUS_EXTRA];

/** 搜索页（`search.tsx`、`search/`）：页面文案里 `search` 开头的整段进来，加上用到的公共词。 */
const SEARCH_EXTRA = ["search", "searchPlaceholder", "results", "allSources", "retry", "actionFailed"];
const searchKeys = [...Object.keys(zh).filter((key) => /^search[A-Z]/u.test(key) && key !== "searchPlaceholder"), ...SEARCH_EXTRA];

const keys = [...new Set([...topicKeys, ...Object.keys(settingsZh), ...EXTRA, ...common, ...MODEL, ...CAPTURE, ...integrations, ...portrait, ...todayKeys, ...statusKeys, ...searchKeys])].sort();
const missing = keys.filter((key) => !(key in zh) || !(key in en));
if (missing.length) throw new Error(`网页文案里没有：${missing.join("、")}`);

function literal(text: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f]/u.test(text)) throw new Error(`文案里有控制字符：${text}`);
  return JSON.stringify(text);
}

const rows = (table: Record<string, string>): string => keys.map((key) => `    (${literal(key)}, ${literal(table[key] ?? "")}),`).join("\n");

const output = `//! 由 \`scripts/gen-settings-text.ts\` 生成，不要手改：网页设置页（\`apps/web/src/i18n/pages/settings.ts\`）
//! 和用到的公共文案，键名和网页一致，按键名排序。占位符写成 \`{name}\`，用 \`settings::t\` 替换。

pub const ZH: &[(&str, &str)] = &[
${rows(zh as Record<string, string>)}
];

pub const EN: &[(&str, &str)] = &[
${rows(en as Record<string, string>)}
];
`;

writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/settings/text.rs"), output);
console.log(`生成 ${keys.length} 条`);
