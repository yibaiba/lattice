# Lattice

> **下一代零膨胀 AI 编程工程护栏** —— 自适应 AIMD 模型分级护栏、OpenSpec 活体规范、7 端统一实时 Hook、10 语言锚定与定向微变异门禁、AutoDream 跨端记忆、零参数多模型并行波次（`lt route` + `lt wave`）与交互式零依赖本地战情室。

[English Documentation (README.md)](./README.md)

---

## 为什么做 Lattice？

Trellis 等传统 AI 规范框架存在模板膨胀、数十个提示词文件污染 Git、多秒级慢 Hook、缺乏防幻觉/防偷懒硬门禁等痛点。Lattice 从第一性原理重新设计：

| 维度                    | 传统工具（如 Trellis）                  | **Lattice**                                                                                                       |
| :---------------------- | :-------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| **Git 污染面**          | 大量模板目录、`index.md` 频繁合并冲突   | **仅 3 项进 Git**：`.lattice/{lattice.yaml, specs/, stream.jsonl}`（`merge=union` 零冲突）                        |
| **运行与存储**          | Python 依赖或原生编译 SQLite 易报错     | **纯 TypeScript（Node ≥ 22.13）** + 原生内置 `node:sqlite` WAL & FTS5                                             |
| **工具与提示面**        | 10+ 命令与冗长工具定义破坏 Prompt Cache | **默认零 MCP 全渐进加载（常驻 ~180 tokens：Hooks + 3 Skills + CLI）**，受限客户端可按需 `--with-mcp` 开启 11 工具 |
| **强弱模型自适应**      | 同一套唠叨规则反而把强模型降智          | **5 层自适应 AIMD 分级（`frontier`/`balanced`/`guided`）** + `lt mode auto\|quiet\|strict` + 高危路径风险保底     |
| **专治模型偷懒/假测试** | 靠文字叮嘱，小模型与偷懒模型经常无视    | **写前实时拦断 + 10 语言符号/导入探针 + Detached Worktree 隔离微变异探针（`lt gate --mutate`）**                  |
| **跨端与零参数路由**    | 客户端隔离，跑多任务要敲一长串参数      | **7 端共享同一大脑 + `lt route` 一次配好 L1/L2 分流与 `--ollama` 本地模型 → 零参数 `lt wave` 直接跑**             |
| **Hook 性能**           | 脚本冷启动动辄数秒                      | **esbuild 单文件极速快路径**（引擎 ~13ms，冷启动总耗时 ~40ms）                                                    |

---

## 7 大 AI 客户端全原生接入

- **Claude Code**：`.claude/settings.json` 全周期 Hook（含 `PreCompact`）+ `.mcp.json` + 3 Skills
- **Antigravity (AGY)**：官方标准工作区插件 `.agents/plugins/lattice/` + 严格 camelCase `protojson` Hook（`PostToolUse → PreInvocation` 队列接力不覆写输出）
- **Gemini CLI**：`.gemini/settings.json`（含 `PreCompress` 压缩前快照 + `startup/resume/clear`）+ 纯 JSON 合规输出
- **Codex CLI**：`.codex/config.toml` + `.codex/hooks.json` + 3 Skills
- **Pi Coding Agent**：零依赖原生扩展 `.pi/extensions/lattice.ts`（含 `model_select` 实时模型上报、可选原生 `pi.registerTool`、`session_before_compact/tree` 快照重注、`/lattice-*` TUI 命令）
- **Cursor / OpenCode**：原生配置 + Git `pre-commit` 兜底门禁

---

## 快速安装

### 方式一：一条命令安装（需 Node ≥ 22.13 + git + pnpm）

**macOS / Linux / WSL2：**

```bash
curl -fsSL https://raw.githubusercontent.com/yibaiba/lattice/main/install.sh | bash
```

**Windows（PowerShell）：**

```powershell
irm https://raw.githubusercontent.com/yibaiba/lattice/main/install.ps1 | iex
```

_（无需管理员权限，自动在 `%LOCALAPPDATA%\lattice\bin` 生成 `.ps1` / `.cmd` / Git Bash 三套垫片并写入当前用户 `Path`，内置 `lt` 同名冲突保护。）_

### 方式二：克隆到本地并全局链接

```bash
git clone https://github.com/yibaiba/lattice.git
cd lattice
pnpm install
pnpm build
pnpm link:global   # 全局注册 `lattice` 与 `lt` 命令
```

### 在任意仓库无损启用

`lt init --auto` 会自动探测本机已安装的 AI 客户端、识别 10 种主流语言（TS/JS、Python、Go、Rust、Java、Kotlin、C#、Ruby、PHP、Swift）与项目规范（`lt pack scan`），并自动从个人跨仓大脑 `~/.lattice/brain.sqlite` 接种匹配技术栈的历史避坑疫苗：

```bash
cd /path/to/your-repo
lt init --auto --dry-run                             # 先预览，不改任何文件
lt init --auto --git-hooks                           # 默认零 MCP 纯渐进模式（常驻 ~180 tokens）+ 自动扫描生成项目规则包
# 可选：全局一次配好 L1/L2 分流或一键注册本地 Ollama 模型，此后所有仓直接零参数跑 lt wave：
lt route                                             # 交互式向导（未配时自动零配置探测本机已装 CLI）
lt route add-driver local-qwen --ollama qwen2.5-coder:14b --set-l1
# 如在无终端/受限客户端需要 11 个 MCP 工具，显式加 --with-mcp：
lt init --auto --with-mcp --all --git-hooks -u your-name
lt doctor                                            # 内置 AGENTS.md / CLAUDE.md 防降智膨胀体检
```

随时一键升级或无痕卸载（`lt self-update` 更新本机全局 CLI 与垫片，`lt upgrade` 刷新仓库内 hooks/skills，`lt uninstall` 精准还原 `AGENTS.md` 与客户端配置中的 Lattice 片段）：

```bash
lt self-update        # 升级本机全局 Lattice 本体（加 --check 可先检查是否有新版）
lt upgrade            # 升级当前仓库的托管 hooks 与 skills
lt uninstall
```

---

## 3 分钟完整实战闭环

```bash
# 1. 先查真实代码与 Monorepo 跨包影响面雷达（零幻觉）
lt map auth
lt blast packages/contracts/src/task.ts#CreateTask

# 2. 为现有模块建立 OpenSpec 活体基线文档
lt spec init auth --tracks "src/auth/**" --req "REQ-AUTH-01:校验签名令牌"

# 3. 起草变更 Spec、跑反偷懒/防幻觉校验，原子锁定进 ready
lt task create "新增令牌轮换" --id AUTH-ROTATE --rigor L2 --domain auth \
  --goal "实现原子级 refresh token 轮换" \
  --non-goal "不改动访问令牌有效期" \
  --delta '### ADDED
#### REQ-AUTH-02: 轮换刷新令牌
轮换成功后，旧刷新令牌不能再次使用。' \
  --allow "src/auth/**" --strict \
  --step "实现 rotateToken" --step "补充单测" \
  --ac "AC-1:轮换测试通过::pnpm test" \
  --context-common "src/auth/token.ts#verifyToken"
lt spec validate AUTH-ROTATE
lt spec ready AUTH-ROTATE

# 4. 认领实现（Hook 全程实时护航），跑 7 合 1 门禁 + 隔离微变异探针抓假测试
lt task claim AUTH-ROTATE
# 实现功能、补齐测试，每完成一步就记录一次。
lt task step AUTH-ROTATE S1
lt task step AUTH-ROTATE S2
# 将实现和测试提交到 Git 后再跑完整门禁。
lt gate AUTH-ROTATE --mutate
lt submit AUTH-ROTATE

# 5. 生成意图级 PR 审查简报、跨模型独立 Review、归档合并 Delta 到 Living Spec
lt explain AUTH-ROTATE
lt relay AUTH-ROTATE --to claude --mode review
# 每一轮通过后再继续，可用 lt next 查看当前进度。
lt relay AUTH-ROTATE --to codex --mode verify
lt archive AUTH-ROTATE

# 6. 零参数一键调度并行 DAG 波次（自动按 L1/L2 分流模型并自动合并），或打开本地交互战情室（http://127.0.0.1:4173）
lt wave --dry-run
lt wave
lt ui
```

### 工作树、审批与恢复

- 用 `lt wave status [runId]` 查看阶段和工作树。中断后执行 `lt wave resume [runId]`，省略 ID 选择最近一次实际运行。已确认的交付可继续验收与合并。外部调用结果未知时，先核对工作树、日志和 `lt replay <taskId>`，再手动完成该步骤。自定义命令不会持久化。用 `lt wave cancel <runId>` 停止调度，运行中的 Worker 由所属进程终止，工作树和认领保留供检查。
- 自动开发任务默认使用 `--delivery implementation`，需要提交有效文件差异。调研任务用 `--delivery research` 提交报告，纯验收任务用 `--delivery verification` 并配置可执行的 AC 验证命令。批量计划使用同名 `delivery` 字段。
- L2 默认允许 Wave 在 Gate 和 Review 通过后自动验证。需要独立验证时，在 `.lattice/lattice.yaml` 设置 `requireIndependentVerify: true`，由区别于实现者和审查者的第三位参与者执行 Verify。
- `lt sync --check` 对照事件历史检查本地状态，`lt sync` 发布积压事件并同步新增记录。历史被改写时，先核对并备份事件文件，再用 `lt sync --rebuild` 重建业务状态。损坏行须先修复。共享同一状态库的进程可以互斥认领，离线分支的冲突需在同步时解决。
- `lt wave` 和 `lt arena run` 要求 Worker 自行提交修改。自定义 `--cmd-override` 脚本也要完成这一步。已有任务工作树含未提交修改时，Wave 会在启动 Worker 前报告路径并保留现场。先用 `lt wt list` 找到目录，再在该目录中运行 `git status --short` 检查。处理完自己的修改后，用 `lt next` 查看下一步。
- 冲突处理脚本（`--resolve-cmd`）需要显式暂存已解决的文件及必要的配套改动。由队列继续 Rebase。L1/L2 工作树丢失时，队列会重新创建工作树并执行集成门禁。`--no-cleanup` 可在成功合并后保留工作树。
- L2 审批绑定提交审核时的版本。纯 Rebase 仅在文件路径、模式和变更前后的对象都一致时沿用审批。解决冲突或改变实现后，按 `lt next` 的提示重新运行门禁、提交任务并完成 Review 和 Verify。
- 先合并独立分支，再归档。强制归档未集成的任务不会解锁下游任务。使用 `lt doctor` 检查缺失依赖、审批、工作树、规格和事件记录。重复的任务 ID 或已存在的同名规格会阻止创建，请先用 `lt task show <id>` 检查已有任务。

### 部分分支合并失败时怎么办

如果其中一个分支发生冲突，`lt wave` 会返回退出码 1 并报告 `merge_failed`。依赖该分支的任务会等待，其他独立任务仍可继续。用 `lt wave plan` 查看哪些任务在等待，用 `lt merge-queue --dry-run` 预览合并队列。

在任务工作树中解决冲突后，依次运行 `lt merge-queue` 和 `lt wave`。执行合并前，请确认主工作树已检出目标分支，队列不会自动切换分支。

---

## 常用进阶命令

- **强弱模型自适应 & 零参数全局路由**：`lt mode [auto|quiet|strict] [--global]`（强模型自动 `frontier` 静音防降智，小模型或连续出错 2 次自动 AIMD 升级 `guided` 强护航，高危路径/高影响面强制风险保底）、`lt route [show|set|reset]`、`lt route add-driver <name> --ollama <model> [--via pi|opencode|ollama] [--set-l1|--set-l2|--set-worker]`、`lt route remove-driver <name>`、`lt brief [id]`（为本地/小模型预烘焙开卷手术包）
- **零心智负担副驾驶与自愈**：`lt next`（一眼告诉你当下最该跑哪条命令）、`lt doctor [--fix]`（自动修复 `.gitignore`/`.gitattributes`、同步事件流、清理孤立 worktree 与 Checkpoint GC ref，并体检根 `AGENTS.md`/`CLAUDE.md` 是否膨胀）
- **黑匣子回放 & GC 安全时间旅行**：`lt ckpt [list|prune]`（锚定 `refs/lattice/checkpoints/*` 防 `git gc` 回收）、`lt replay [taskId]` / `lt fork <checkpointId> --reason "换方案避免死循环"`
- **多模型并行隔离竞速**：`lt arena run <taskId> --models claude,codex [--concurrency 2] --mutate` → `lt arena pick <taskId> <winner>`
- **多任务 DAG 自愈波次编排与智能合并队列**：`lt plan apply <plan.yaml>`（批量建图 + 环检测）、`lt task create --from-blast <ref>`（按影响面一键填好 `allow` 与上下文切片）、`lt gate list|add|rm`（CLI 管理验证命令）、`lt wave [--dry-run|--no-merge|--no-review|--mutate]` / `lt wave plan`（零参数按全局路由自动分派多 Worktree 并发、L1/L2 分流、门禁/抗讨好审校打回自动修复循环 + 默认串行自动合并）、`lt merge-queue [--resolve-with <client>]`、`lt task release|cancel|reap`
- **10 语言图感知定位 & 审计 Trailers**：`lt map [query]`（基于 `repo_edges` 的 Personalized PageRank 自动聚焦当前任务邻域）、`lt slice <file#symbol>`、`lt blast <file#symbol>`、`lt explain [id] --trailers`
- **记忆 3 层渐进检索（FTS5 + 中文双通道 + 可选纯 JS 向量 RRF）& AutoDream**：`lt mem search/timeline/get`、`lt mem set key value`、`lt mem export`、`lt mem compact [--llm]`、`lt mem graduate --apply`
- **规则包自动扫描 & 外置可插拔 Skills**：`lt pack scan|list|apply|add <path|url>`（支持按当前项目代码自动推导规则包或导入外部 `.yaml`）、`lt skill list|add <path|url>|remove <name>`（一键安装/同步跨端外部技能）
- **模型质量 & 成本 ROI 遥测雷达 & 交互式战情室**：`lt stats --by-model`（按模型族统计拦截、幻觉、Tokens 与美元成本）、`lt ui`（页面一键切 Mode、配 Route、Preview/Run Wave、实时 SSE、行级 Diff 评论打回与 Worker 日志流）

## 可靠性基准

运行 `pnpm build` 后，用 `pnpm --silent bench:reliability` 测试长历史场景。加上 `--active` 可改测 1 万个任务中 1,000 个已认领的场景。两种模式都使用临时 Git 仓库，向标准输出写入 JSON。

默认模式对 1 万和 10 万事件各执行三次完整重建。查看 `metrics["rebuild-100000"].passes` 可了解每个阶段的实际耗时和进程 CPU 时间，单位均为毫秒。每轮先在内存校验，再清空投影、写入 SQLite、恢复租约并提交。每轮结束后核对六张表的数据摘要，校验时间单独排除。建议在同一台机器上比较多轮中位数，三次样本不足以判断尾延迟。

Hook 冷启动基准共 50 轮，每轮按空 Node 进程（`startup-empty-node`）、完整 CLI（`hook-cold`）、仅导入 Hook 包的进程（`startup-bundle-process`）、完整 CLI 的顺序运行，下一轮反向执行。这三项都包含进程创建和退出。`startup-bundle-import` 在导入进程内部单独记录导入耗时（`rawMs`）和 CPU 时间（`rawCpuMs`），单位为毫秒。对照数据按轮次对应，`hook-cold.rawMs` 每两个样本对应一轮。各项分位数不能直接相减来估算阶段耗时。

## 开源协议

MIT
