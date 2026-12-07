/** 把 item 移到最近使用列表末尾，只保留最近 max 个。已在末尾时原样返回（便于 React 跳过更新）。 */
export function touchRecent<T>(list: readonly T[], item: T, max: number): readonly T[] {
  if (list[list.length - 1] === item) return list;
  return [...list.filter((value) => value !== item), item].slice(-max);
}
