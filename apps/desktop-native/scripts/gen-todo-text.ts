/**
 * 把网页 TODO 页用到的中英文文案生成到 `src/todos/text.rs`，原生页和网页用同一份字符串（键名也一样）。
 * 网页改了文案后重新运行：`bun apps/desktop-native/scripts/gen-todo-text.ts`。
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { en, zh } from "../../web/src/i18n/messages.ts";

/** 键名以这些开头的，或在 EXTRA 里的，才生成。 */
const PREFIXES = ["tasks", "navTasks"];
const EXTRA = ["reload", "retry", "cancel", "closeForm", "dshDeckT3Local"];

const keys = Object.keys(zh)
  .filter((key) => PREFIXES.some((prefix) => key.startsWith(prefix)) || EXTRA.includes(key))
  .sort();

function literal(text: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f]/u.test(text)) throw new Error(`文案里有控制字符：${text}`);
  return JSON.stringify(text);
}

const rows = (table: Record<string, string>): string => keys.map((key) => `    (${literal(key)}, ${literal(table[key] ?? "")}),`).join("\n");

const output = `//! 由 \`scripts/gen-todo-text.ts\` 生成，不要手改：网页 TODO 页（\`apps/web/src/i18n/pages/tasks.ts\`）
//! 的中英文文案，键名和网页一致，按键名排序。占位符写成 \`{name}\`，用 \`todos::text::t\` 替换。

pub const ZH: &[(&str, &str)] = &[
${rows(zh as Record<string, string>)}
];

pub const EN: &[(&str, &str)] = &[
${rows(en as Record<string, string>)}
];
`;

writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/todos/text.rs"), output);
console.log(`生成 ${keys.length} 条`);
