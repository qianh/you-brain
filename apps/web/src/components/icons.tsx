import type { ReactNode } from "react";

import artwork from "./icon-markup.json";

/**
 * 图标图形在 `icon-markup.json`：统一 24×24 视框的极简单线矢量图标（Lucide / Magpie / T3 Code 同款
 * 1.5px 精细线条风格，无杂色底纹）。原生壳（`apps/desktop-native`）共用同一份文件。
 */
const MARKUP = artwork.icons;

export type CanonicalIcon = keyof typeof MARKUP;

/** Names already used by the current pages. */
export type IconAlias = "chevron" | "chevronUp" | "pulse";

export type IconName = CanonicalIcon | IconAlias;

const ALIAS: Record<IconAlias, CanonicalIcon> = {
  chevron: "chevron-down",
  chevronUp: "chevron-up",
  pulse: "activity",
};

function canonical(name: IconName): CanonicalIcon {
  if (name in ALIAS) return ALIAS[name as IconAlias];
  return name as CanonicalIcon;
}

/** 与 Alma (Lucide) 一致的精细笔重：小尺寸略微加粗保证清晰，常规尺寸 1.75px。 */
function strokeFor(size: number): number {
  if (size <= 13) return 1.9;
  if (size <= 18) return 1.75;
  return size < 28 ? 1.65 : 1.5;
}

function Artwork({ markup, size, stroke }: { markup: string; size: number; stroke: number }): ReactNode {
  return (
    <svg
      className="ub-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}

export function Icon({ name, size = 16 }: { name: IconName; size?: number }): ReactNode {
  return <Artwork markup={MARKUP[canonical(name)]} size={size} stroke={strokeFor(size)} />;
}

export type SourceIconName = keyof typeof artwork.sources;

export function isSourceIcon(source: string): source is SourceIconName {
  return Object.hasOwn(artwork.sources, source);
}

/** 会话来源（Claude Code、Codex 等）的标志。 */
export function SourceIcon({ source, size = 16 }: { source: SourceIconName; size?: number }): ReactNode {
  return <Artwork markup={artwork.sources[source]} size={size} stroke={strokeFor(size)} />;
}

export function BrandMark({ size = 22, label }: { size?: number; label?: string }) {
  const micro = !label && size <= 16;
  const mark = micro ? artwork.brand.micro : size <= 32 ? artwork.brand.small : artwork.brand.symbol;
  return (
    <svg
      className="brand-mark"
      width={label ? size * 3.88 : size}
      height={size}
      viewBox={label ? "0 0 388 100" : micro ? "0 0 16 16" : "0 0 100 100"}
      fill="currentColor"
      fillRule="evenodd"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <path d={mark} />
      {label && <path transform="translate(114 14)" d={artwork.brand.word} />}
    </svg>
  );
}
