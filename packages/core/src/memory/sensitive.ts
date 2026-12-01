import { TWIN_SCAN } from "../consolidate/twin.js";

/**
 * What a memory must not carry (docs/记忆系统设计.md 4.3): the same patterns the twin is
 * scanned with — keys, phone numbers, email addresses, IP addresses and full local paths.
 * Returns the names of the kinds found; an empty list means the text may be kept.
 */
export function memorySensitiveKinds(text: string): string[] {
  const found: string[] = [];
  for (const { name, pattern } of TWIN_SCAN) {
    const once = new RegExp(pattern.source, pattern.flags.replace("g", ""));
    if (once.test(text)) found.push(name);
  }
  return found;
}
