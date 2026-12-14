import type { ReactNode } from "react";

import { Icon, isSourceIcon, SourceIcon, type IconName } from "./icons.js";

export type TileSize = "md" | "sm";

export function SourceTile({
  source,
  size = "md",
  label,
}: {
  source: string;
  size?: TileSize;
  label?: string;
}) {
  const known = isSourceIcon(source);
  const letter = (label ?? source).trim().slice(0, 1).toUpperCase() || "·";
  return (
    <span
      className={["tile", size === "sm" ? "sm" : "", known ? `source-${source}` : ""].filter(Boolean).join(" ")}
      aria-hidden="true"
      title={label}
    >
      {known ? (
        <SourceIcon source={source} size={size === "sm" ? 13 : 18} />
      ) : (
        <span className="tile-letter">{letter}</span>
      )}
    </span>
  );
}

/** @deprecated Use SourceTile. Kept so existing pages keep compiling. */
export function SourceMark({ source }: { source: string }) {
  return <SourceTile source={source} />;
}

const SWATCHES = 8;

export function swatchIndex(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % SWATCHES;
}

export function ProviderTile({
  provider,
  label,
  size = "md",
}: {
  provider: string;
  label?: string;
  size?: TileSize;
}) {
  const text = (label ?? provider).trim();
  const letter = text.slice(0, 1).toUpperCase() || "·";
  return (
    <span className={["tile", `swatch-${swatchIndex(provider) + 1}`, size === "sm" ? "sm" : ""].filter(Boolean).join(" ")} aria-hidden="true" title={text}>
      <span className="tile-letter">{letter}</span>
    </span>
  );
}

const DEVICE_ICON: Record<string, IconName> = {
  desktop: "laptop",
  server: "server",
  virtual: "cloud",
};

export function DeviceTile({
  kind,
  size = "md",
}: {
  kind: string;
  size?: TileSize;
}) {
  const icon = DEVICE_ICON[kind] ?? "laptop";
  return (
    <span className={["tile", "swatch-8", size === "sm" ? "sm" : ""].filter(Boolean).join(" ")} aria-hidden="true">
      <Icon name={icon} size={size === "sm" ? 12 : 16} />
    </span>
  );
}

export function Tile({ children, size = "md" }: { children: ReactNode; size?: TileSize }) {
  return <span className={size === "sm" ? "tile sm" : "tile"}>{children}</span>;
}
