import Prism from "prismjs";
// Notion 同款分词器:核心自带 markup/css/clike/javascript,这里补齐语言选择器里列的其余语言。
import "prismjs/components/prism-bash";
import "prismjs/components/prism-typescript";
import "prismjs/components/prism-python";
import "prismjs/components/prism-json";
import "prismjs/components/prism-yaml";
import "prismjs/components/prism-markdown";
import "prismjs/components/prism-sql";
import "prismjs/components/prism-go";
import "prismjs/components/prism-rust";
import "prismjs/components/prism-java";
import "prismjs/components/prism-c";
import "prismjs/components/prism-cpp";
import "prismjs/components/prism-powershell";
import "prismjs/components/prism-docker";
import "prismjs/components/prism-diff";
import "prismjs/components/prism-mermaid";
import "prismjs/components/prism-kotlin";
import "prismjs/components/prism-swift";
import "prismjs/components/prism-csharp";
import "prismjs/components/prism-objectivec";
import "prismjs/components/prism-scala";
import "prismjs/components/prism-dart";
import "prismjs/components/prism-groovy";
import "prismjs/components/prism-ruby";
// php 依赖 markup-templating,要先加载。
import "prismjs/components/prism-markup-templating";
import "prismjs/components/prism-php";
import "prismjs/components/prism-perl";
import "prismjs/components/prism-lua";
import "prismjs/components/prism-r";
import "prismjs/components/prism-julia";
import "prismjs/components/prism-matlab";
import "prismjs/components/prism-haskell";
import "prismjs/components/prism-elixir";
import "prismjs/components/prism-erlang";
import "prismjs/components/prism-clojure";
import "prismjs/components/prism-graphql";
import "prismjs/components/prism-protobuf";
import "prismjs/components/prism-solidity";
import "prismjs/components/prism-toml";
import "prismjs/components/prism-latex";
import "prismjs/components/prism-makefile";
import "prismjs/components/prism-scss";
import "prismjs/components/prism-less";
import "prismjs/components/prism-nix";

/** Notion 语言名 → Prism 语言 key(小写已归一)。 */
const LANGUAGE_ALIASES: Record<string, string> = {
  "plain text": "",
  bash: "bash",
  shell: "bash",
  sh: "bash",
  zsh: "bash",
  console: "bash",
  python: "python",
  py: "python",
  json: "json",
  javascript: "javascript",
  js: "javascript",
  typescript: "typescript",
  ts: "typescript",
  markdown: "markdown",
  md: "markdown",
  html: "markup",
  xml: "markup",
  markup: "markup",
  css: "css",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  java: "java",
  go: "go",
  golang: "go",
  rust: "rust",
  c: "c",
  "c++": "cpp",
  cpp: "cpp",
  docker: "docker",
  dockerfile: "docker",
  diff: "diff",
  powershell: "powershell",
  pwsh: "powershell",
  ps1: "powershell",
  "c#": "csharp",
  "objective-c": "objectivec",
  ...Object.fromEntries(
    [
      "mermaid", "kotlin", "swift", "scala", "dart", "groovy", "ruby", "php", "perl", "lua", "r", "julia", "matlab", "haskell", "elixir",
      "erlang", "clojure", "graphql", "protobuf", "solidity", "toml", "latex", "makefile", "scss", "less", "nix",
    ].map((name) => [name, name]),
  ),
};

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** 用 Prism(与 Notion 同一 grammar)高亮;未知语言原样转义。 */
export function highlightCode(text: string, language: string | undefined): string {
  const key = LANGUAGE_ALIASES[(language ?? "").trim().toLowerCase()] ?? "";
  if (key === "" || !Prism.languages[key]) return escapeHtml(text);
  try {
    return Prism.highlight(text, Prism.languages[key], key);
  } catch {
    return escapeHtml(text);
  }
}
