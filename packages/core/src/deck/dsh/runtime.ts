import { existsSync } from "node:fs";
import { mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { LlmProvider } from "@you-brain/protocol";

import type { SearchProvider } from "../../auth/search-secrets.js";
import { LLM_PRESETS } from "../../llm/presets.js";
import type { DshProviderRoute } from "../../llm/registry-types.js";
import { SEARCH_KEY_ENV, readSearchActive } from "./search-config.js";
import { bundledDsh, type BundledDsh } from "./bundled.js";
import { DSH_LOGIN_PROVIDERS, DshLogin, type DshLoginProviderId, type DshLoginView } from "./login.js";
import { DshWeb, type DshWebState } from "./web.js";
import { locateNode, type LocatedNode } from "./node.js";
import { detectDshPlugins, renderDshPatch, type DshPluginStatus } from "./patch.js";
import { fetchMagpieModels, magpieRoute } from "./magpie.js";

/** 开发布局下 sidecar 在仓库根的 sidecars/dsh-host；打包后用环境变量或配置指定。 */
export function defaultSidecarDir(): string {
  return fileURLToPath(new URL("../../../../../sidecars/dsh-host", import.meta.url));
}

export interface DshRuntimeOptions {
  dataDir: string;
  homeDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  getApiKey?: ((provider: LlmProvider) => string | null | undefined | Promise<string | null | undefined>) | undefined;
  /** 设置里的 LLM 选择（provider + 地址）；选了 magpie 时指挥台照它挂网关路由。取的是活值，设置改了下次生成补丁就生效。 */
  getLlmConfig?: (() => { provider: LlmProvider; baseUrl: string } | Promise<{ provider: LlmProvider; baseUrl: string }>) | undefined;
  /** 统一模型池里全部已启用的 HTTP API / Magpie 路由。提供后替代仅限 magpie 的旧逻辑。 */
  getDshProviders?: (() => Promise<DshProviderRoute[]>) | undefined;
  /** 第三方搜索服务（Exa）的 Key；有 Key 才给 dsh 挂对应的搜索 MCP。 */
  getSearchKey?: ((provider: SearchProvider) => string | null | undefined | Promise<string | null | undefined>) | undefined;
  sidecarDir?: string | undefined;
  /** 守护进程可执行文件路径，用来找随 App 打包的 DSH 运行时（缺省 process.execPath）。 */
  execPath?: string | undefined;
  /** 强制指定 node 路径（缺省自动找 ≥24.9 的）。 */
  nodePath?: string | undefined;
  /**
   * 让 dsh 挂载 you-brain 自己的 MCP（搜索、话题、今日、分身、知识库…）。
   * 缺省：打包版自动用守护进程自身（`<exe> mcp`），开发环境（可执行文件是 bun）不挂。
   */
  mcpLaunch?: { command: string; args: readonly string[] } | undefined;
  /** 测试注入。 */
  locateNodeImpl?: typeof locateNode;
  detectPluginsImpl?: typeof detectDshPlugins;
}

interface BaseStatus {
  at: number;
  node: LocatedNode | null;
  plugins: DshPluginStatus[];
  problem: string | null;
}

/** 设置里已有的供应商 Key → dsh 环境层凭据（pi-ai 与 DeepSeek 适配器读取的变量名）。 */
const WEB_KEY_ENV: ReadonlyArray<readonly [LlmProvider, string]> = [
  ["deepseek", "DEEPSEEK_API_KEY"],
  ["claude", "ANTHROPIC_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["magpie", "MAGPIE_API_KEY"],
];

function dshRouteKeyEnv(id: string): string {
  return `UBRAIN_DSH_KEY_${id.replace(/[^a-zA-Z0-9]+/gu, "_").toUpperCase()}`;
}
const STATUS_TTL_MS = 60_000;
/** 启用的第三方搜索记在 `<数据目录>/deck/dsh/` 下这个文件里。 */
export const SEARCH_CONFIG_FILE = "search.json";
/** dsh 子进程只拿到这几个环境变量 + 密钥，不继承 daemon 的整个环境。 */
const FORWARDED_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "SHELL",
  // 代理：fake-ip 模式下本机 DNS 解析到 198.18.x.x，dsh 的公网校验会拒绝；
  // 拿到代理变量后 dsh 改由代理解析域名，web_fetch 才能出网。
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

export class DshRuntime {
  readonly #options: DshRuntimeOptions;
  readonly #root: string;
  readonly #bundled: BundledDsh | null;
  #base: BaseStatus | null = null;
  #web: DshWeb | null = null;
  /** 正在创建 dsh 界面:页面并发轮询时只建一次,避免重复建链(EEXIST)和多开进程。 */
  #webInit: Promise<DshWebState | null> | null = null;
  #login: DshLogin | null = null;

  constructor(options: DshRuntimeOptions) {
    this.#options = options;
    this.#root = join(options.dataDir, "deck", "dsh");
    this.#bundled = bundledDsh(options.execPath ?? process.execPath, options.env ?? process.env);
  }

  /**
   * sidecar 的位置，依次：构造参数 → 环境变量 → `<dataDir>/deck/dsh/sidecar`（安装版用：
   * 编译后的二进制里没有仓库目录，把宿主目录链接/放到这里）→ 开发布局下的仓库目录。
   */
  get sidecarDir(): string {
    const explicit = this.#options.sidecarDir ?? this.#options.env?.YOU_BRAIN_DSH_HOST_DIR;
    if (explicit !== undefined && explicit !== "") return explicit;
    // 随 App 打包的运行时优先（用户机器上没有 Node 24，也没有仓库）。
    if (this.#bundled !== null) return this.#bundled.sidecarDir;
    const installed = join(this.#root, "sidecar");
    return existsSync(join(installed, "login-oauth.mjs")) ? installed : defaultSidecarDir();
  }

  /** 前置条件：DSH 依赖已装、Node ≥24.9。缓存一分钟。 */
  async #baseStatus(force: boolean): Promise<BaseStatus> {
    const cached = this.#base;
    if (!force && cached && Date.now() - cached.at < STATUS_TTL_MS) return cached;
    const plugins = (this.#options.detectPluginsImpl ?? detectDshPlugins)({
      homeDir: this.#options.homeDir,
      sidecarDir: this.sidecarDir,
      ...(this.#options.env !== undefined ? { env: this.#options.env } : {}),
    });
    // 显式指定的 node 优先；其次随 App 打包的；最后才去用户机器上找。
    const nodeOverride = this.#options.nodePath ?? this.#bundled?.node;
    const node = await (this.#options.locateNodeImpl ?? locateNode)({
      homeDir: this.#options.homeDir,
      ...(this.#options.env !== undefined ? { env: this.#options.env } : {}),
      ...(nodeOverride !== undefined ? { override: nodeOverride } : {}),
    });
    let problem: string | null = null;
    if (!existsSync(join(this.sidecarDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"))) {
      problem = `DSH 宿主依赖未安装：在 ${this.sidecarDir} 用 Node 24 运行 npm install`;
    } else if (node === null) {
      problem = "找不到 Node ≥ 24.9（DSH 的运行要求）；请安装 Node 24，或设置 YOU_BRAIN_NODE24 指向它";
    }
    this.#base = { at: Date.now(), node, plugins, problem };
    return this.#base;
  }

  /**
   * 启动（或确认已在运行）嵌入指挥台页面的 dsh Web 界面。前置条件不满足时返回 error 状态；
   * 其余情况立即返回当前状态，页面轮询到 ready 即可。
   */
  async webState(retry = false): Promise<DshWebState> {
    if (this.#web !== null) return this.#web.ensureStarted(retry);
    this.#webInit ??= this.#initWeb().finally(() => {
      this.#webInit = null;
    });
    const problem = await this.#webInit;
    if (problem !== null) return problem;
    // await 之后 #web 已由 #initWeb 赋值(期间被 close 掉则为空)。
    const web = this.#web as DshWeb | null;
    return web === null ? { state: "error", error: "DeepSeek Harness 已关闭" } : web.ensureStarted();
  }

  /** 建好 dsh 界面并赋给 #web;前置条件不满足时返回 error 状态。 */
  async #initWeb(): Promise<DshWebState | null> {
    const base = await this.#baseStatus(false);
    if (base.problem !== null || base.node === null) {
      return { state: "error", error: base.problem ?? "找不到 Node ≥ 24.9" };
    }
    const dshHome = join(this.#root, "home");
    const workDir = join(this.#root, "work");
    await mkdir(workDir, { recursive: true });
    await this.#ensureWorkAgentsMd(workDir);
    await this.#linkProfileModules(dshHome, "web");
    const node = base.node;
    // daemon 被强杀或崩溃时 DSH 会成孤儿，预加载的监视脚本让它在父进程消失后自行退出。
    const parentWatch = join(this.sidecarDir, "parent-watch.mjs");
    this.#web = new DshWeb({
      nodePath: node.path,
      ...(existsSync(parentWatch) ? { nodeArgs: ["--import", pathToFileURL(parentWatch).href] } : {}),
      binPath: join(this.sidecarDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"),
      cwd: join(this.#root, "work"),
      // DSH 的定时任务（自动化任务）只在它运行时触发：随 U-Brain 常驻，崩溃后自动拉起。
      keepAlive: { maxRestarts: 5, baseDelayMs: 2_000, stableMs: 60_000 },
      env: async () => {
        // YOU_BRAIN_DATA_DIR：u-brain-bridge 插件据此读 daemon.json，回调 daemon 的 GUI 桥接口。
        const env: Record<string, string> = { DSH_HOME: dshHome, YOU_BRAIN_DATA_DIR: this.#options.dataDir };
        const source = this.#options.env ?? process.env;
        for (const name of FORWARDED_ENV) {
          const value = source[name];
          if (value !== undefined && value !== "") env[name] = value;
        }
        // Node 24 的 fetch 会走 HTTP(S)_PROXY，但只认小写 no_proxy（大写不生效）；
        // dsh 插件（u-brain-bridge/login/reference）都要 fetch 本机 daemon（127.0.0.1），
        // 不排除环回的话，这些调用会被本机代理拖到秒级。只排除环回，公网代理行为不变。
        env["no_proxy"] = [source["no_proxy"], source["NO_PROXY"], "127.0.0.1", "localhost", "::1"]
          .filter((v) => v !== undefined && v !== "")
          .join(",");
        // 设置里已有的供应商 Key 交给 dsh 做环境层凭据；订阅登录和其它设置在 dsh 界面里完成。
        for (const [provider, name] of WEB_KEY_ENV) {
          let key = "";
          try {
            key = (await this.#options.getApiKey?.(provider))?.trim() ?? "";
          } catch {
            // 钥匙串读不到就不给，dsh 界面里仍可自行配置。
          }
          if (key !== "") env[name] = key;
        }
        // pi-ai 客户端没有凭据就拒绝发请求（No API key for provider），而本机 Magpie 网关
        // 不校验 Key：设置选了 magpie 但钥匙串里没存时，给个占位值让请求发得出去。
        const llmConfig = await this.#options.getLlmConfig?.();
        if (llmConfig?.provider === "magpie" && env["MAGPIE_API_KEY"] === undefined) {
          env["MAGPIE_API_KEY"] = "local";
        }
        // 统一模型池里所有已启用的 API 服务商凭据走独立环境变量，不写进补丁 YAML。
        const unifiedRoutes = await this.#options.getDshProviders?.().catch(() => null);
        if (unifiedRoutes) {
          for (const route of unifiedRoutes) {
            const envName = dshRouteKeyEnv(route.id);
            env[envName] = route.apiKey || "local";
          }
        }
        // 启用的第三方搜索的 Key 只走环境变量，不写进补丁文件。
        const search = await this.#activeSearch();
        if (search !== null) env[SEARCH_KEY_ENV[search.provider]] = search.key;
        return env;
      },
      patches: async () => {
        // 用订阅登录过的供应商（凭据库里有记录）都把路由挂进 dsh，界面里才选得到。
        const credentials = await readFile(join(dshHome, ".credentials.yaml"), "utf8").catch(() => "");
        const signedIn = DSH_LOGIN_PROVIDERS.filter((provider) => credentials.includes(`llm-pi-ai/${provider.id}:`));
        const piAiProviders: Record<string, unknown> = Object.fromEntries(
          signedIn.map((provider) => [provider.id, {}]),
        );
        const unifiedRoutes = await this.#options.getDshProviders?.().catch(() => null);
        if (unifiedRoutes && unifiedRoutes.length > 0) {
          for (const route of unifiedRoutes) {
            piAiProviders[route.id === "api-magpie" ? "magpie" : route.id] = {
              displayName: route.name,
              api: route.apiFormat === "anthropic" ? "anthropic-messages" : "openai-completions",
              baseURL: route.baseUrl,
              apiKeyEnv: dshRouteKeyEnv(route.id),
              models: route.models.map((m) => ({ ...m })),
            };
          }
        } else {
          // 兼容未接统一模型池的旧测试：选了 Magpie 时挂载网关目录。
          const magpie = await this.#magpieRoute();
          if (magpie !== null) piAiProviders["magpie"] = magpie;
        }
        // 随 App 带的本地插件（GUI App 桥）。文件不在就不挂（比如精简过的开发环境）。
        const bridge = join(this.sidecarDir, "plugins", "u-brain-bridge.mjs");
        const searchPlugin = join(this.sidecarDir, "plugins", "u-brain-search.mjs");
        const text = renderDshPatch({
          plugins: base.plugins,
          mcp: this.#mcpLaunch(),
          webSearchProvider: (await this.#activeSearch())?.provider,
          piAiProviders: Object.keys(piAiProviders).length > 0 ? piAiProviders : null,
          localPlugins: [
            ...(existsSync(bridge) ? [{ id: "u-brain-bridge", path: bridge }] : []),
            // Exa / Tavily 搜索后端：只注册，选不选由上面的 webSearchProvider 决定。
            ...(existsSync(searchPlugin) ? [{ id: "u-brain-search", path: searchPlugin }] : []),
            // 设置页里的“订阅登录”区块（前端 + 宿主路由，是个带 dsh.client 声明的包，按包名加载）。
            ...(existsSync(join(this.sidecarDir, "node_modules", "u-brain-login", "package.json"))
              ? [{ id: "u-brain-login", path: "u-brain-login" }]
              : []),
            // @ 引用 U-Brain 的会话/话题/知识库（前端 @ 候选 + 宿主展开路由 + agent/pre-step 注入）。
            ...(existsSync(join(this.sidecarDir, "node_modules", "u-brain-reference", "package.json"))
              ? [{ id: "u-brain-reference", path: "u-brain-reference" }]
              : []),
          ],
          // 品牌换成 U-Brain：顶掉 web 档里的官方品牌包（行 id 是 dsh-web-app 的 ui-brand-official）。
          brandPlugin: existsSync(join(this.sidecarDir, "node_modules", "u-brain-brand", "package.json")) ? "u-brain-brand" : undefined,
        });
        const files: string[] = [];
        if (text !== "[]\n") {
          const generated = join(this.#root, "generated.web.patch.yml");
          await writeFile(generated, text, "utf8");
          files.push(generated);
        }
        const user = join(this.#root, "user.patch.yml");
        if (await readFile(user, "utf8").then(() => true, () => false)) files.push(user);
        return files;
      },
    });
    return null;
  }

  /**
   * 当前生效的第三方搜索：设置里启用了某个后端、且它的 Key 还在，才算；否则返回 null，dsh 仍走自带的 DeepSeek 搜索。
   * env 和补丁都从这里取，两边不会各说各话。
   */
  async #activeSearch(): Promise<{ provider: SearchProvider; key: string } | null> {
    const provider = await readSearchActive(join(this.#root, SEARCH_CONFIG_FILE));
    if (provider === null) return null;
    try {
      const key = (await this.#options.getSearchKey?.(provider))?.trim() ?? "";
      return key === "" ? null : { provider, key };
    } catch {
      return null;
    }
  }

  /** 搜索或模型设置变了：重启 dsh，让它按新补丁和环境重载。dsh 没在运行就什么都不做。 */
  refresh(): void {
    this.#web?.restart();
  }

  async #ensureWorkAgentsMd(workDir: string): Promise<void> {
    const target = join(workDir, "AGENTS.md");
    const existing = await readFile(target, "utf8").catch(() => "");
    if (existing.trim() !== "") return;
    const guide = [
      "# U-Brain 指挥台协作约定",
      "",
      "- 默认用中文沟通，先说结论，简洁直接；保护用户已有修改，危险或不可逆操作先经用户明确确认。",
      "- 当前环境已挂载 `youbrain` MCP 工具：",
      "  - 涉及用户长期偏好、产品/方案权衡或沟通风格时，调用 `get_portrait`（默认 `full`）。",
      "  - 涉及具体代码仓库或已有业务项目时，调用 `get_portrait` 传 `variant=\"projects\"` 与 `project=\"<仓库或项目名>\"` 按需获取该项目既有决定。",
      "  - 涉及近期进展、待办或历史上下文时，优先用 `get_today`、`get_topics`、`get_topic` 或 `search_sessions` 查证后再回答。",
      "",
    ].join("\n");
    await writeFile(target, guide, "utf8").catch(() => undefined);
  }

  /**
   * 设置选了 Magpie 时的 llm-pi-ai 路由：模型目录从网关现拉（本机调用，失败就不挂，
   * 指挥台里只是看不到 magpie，不影响其他路由）；没选 magpie 或网关没开返回 null。
   */
  async #magpieRoute(): Promise<Record<string, unknown> | null> {
    const llm = await this.#options.getLlmConfig?.();
    if (llm === undefined || llm.provider !== "magpie") return null;
    const baseUrl = (llm.baseUrl.trim() !== "" ? llm.baseUrl.trim() : LLM_PRESETS.magpie.baseUrl).replace(/\/+$/u, "");
    let key = "";
    try {
      key = (await this.#options.getApiKey?.("magpie"))?.trim() ?? "";
    } catch {
      // 钥匙串读不到就当没有 Key，本机网关照样能用。
    }
    const models = await fetchMagpieModels({ baseUrl, ...(key !== "" ? { apiKey: key } : {}) }).catch(() => null);
    if (models === null || models.length === 0) return null;
    return magpieRoute({ baseUrl, models });
  }

  /** you-brain 自己的 MCP：显式配置优先；打包版用守护进程自身的 `mcp` 子命令。 */
  #mcpLaunch(): { command: string; args: readonly string[]; env: Record<string, string> } | undefined {
    const launch =
      this.#options.mcpLaunch ??
      (this.#bundled !== null ? { command: this.#options.execPath ?? process.execPath, args: ["mcp"] } : undefined);
    if (launch === undefined) return undefined;
    // 数据目录显式传给 MCP 子进程：它据此找本地库和 daemon.json。
    return { ...launch, env: { YOU_BRAIN_DATA_DIR: this.#options.dataDir } };
  }

  /** 订阅登录的状态（各供应商是否已登录、是否正在等授权）。 */
  async loginView(): Promise<DshLoginView[]> {
    return (await this.#loginManager()).view();
  }

  async loginAction(action: "start" | "cancel" | "logout", id: DshLoginProviderId): Promise<DshLoginView[]> {
    const login = await this.#loginManager();
    if (action === "start") login.start(id);
    else if (action === "cancel") login.cancel(id);
    else {
      await login.logout(id);
      this.#web?.restart();
    }
    return login.view();
  }

  async #loginManager(): Promise<DshLogin> {
    if (this.#login !== null) return this.#login;
    const base = await this.#baseStatus(false);
    if (base.problem !== null || base.node === null) throw new Error(base.problem ?? "找不到 Node ≥ 24.9");
    const dshHome = join(this.#root, "home");
    await mkdir(dshHome, { recursive: true });
    this.#login = new DshLogin({
      nodePath: base.node.path,
      script: join(this.sidecarDir, "login-oauth.mjs"),
      dshHome,
      env: () => {
        const env: Record<string, string> = {};
        const source = this.#options.env ?? process.env;
        for (const name of FORWARDED_ENV) {
          const value = source[name];
          if (value !== undefined && value !== "") env[name] = value;
        }
        return env;
      },
      onSignedIn: () => {
        // 登录成功：重启 dsh 界面，让它挂上新的模型路由。
        this.#web?.restart();
      },
    });
    return this.#login;
  }

  async close(): Promise<void> {
    this.#login?.stop();
    this.#login = null;
    this.#web?.stop();
    this.#web = null;
  }

  /**
   * dsh 从 `<home>/profiles/<档案名>/` 解析档案内插件；把它的 node_modules 指到 sidecar 的
   * 依赖目录，子代理包（claude-code / codex / acp）就能被找到。
   */
  async #linkProfileModules(dshHome: string, profile: string): Promise<void> {
    const profileDir = join(dshHome, "profiles", profile);
    await mkdir(profileDir, { recursive: true });
    const link = join(profileDir, "node_modules");
    const target = join(this.sidecarDir, "node_modules");
    // 已经指向同一目录就不动:dsh 进程可能正在用它。
    if ((await readlink(link).catch(() => null)) === target) return;
    await rm(link, { recursive: true, force: true });
    try {
      await symlink(target, link, "dir");
    } catch (error) {
      // 另一个进程(比如退出中的旧 daemon)刚建好同样的链接,也算成功。
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || (await readlink(link).catch(() => null)) !== target) throw error;
    }
  }
}
