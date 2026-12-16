# Lattice

[![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Default Footprint](<https://img.shields.io/badge/default%20context-~180%20tokens%20(zero%20MCP)-0969da>)](#支持的客户端与语言)
[![Clients](https://img.shields.io/badge/clients-7%20supported-1f2328)](#支持的客户端与语言)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文**

**为 Claude Code、Codex CLI、Gemini CLI、Cursor、Pi、Antigravity 和 OpenCode 提供统一的本地门禁、跨端记忆与多任务编排层。**

Lattice 使用纯 TypeScript 编写，基于 Node.js 内置 `node:sqlite` 运行，无需后台常驻进程、Python 环境或原生 SQLite 编译。默认采用 Hook + CLI + 按需技能运行，不注入冗余 MCP 工具定义，仅在需要时显式开启。

| 默认上下文开销                   | Hook 热路径延迟      | 多端与语言支持             | 并发可靠性验证                 |
| :------------------------------- | :------------------- | :------------------------- | :----------------------------- |
| **`~180 tokens`**（零 MCP 默认） | **`1.78 ms`**（P50） | **`7` 客户端 / `11` 语言** | **`100 / 100`** 并发认领零冲突 |

![Lattice 控制台](./docs/assets/war-room-zh.png)
_`lt ui` 本地控制台：多仓库状态、任务 DAG 波次、模式与路由切换、行级 Diff 审查与意图简报（内置中英文切换，零外部依赖，仅监听本机回环地址）。_

---

## 方案对比

| 维度           | 直接使用 AI 工具   | 重提示词 / 重 MCP 框架         | **Lattice**                                                          |
| :------------- | :----------------- | :----------------------------- | :------------------------------------------------------------------- |
| **上下文开销** | 0                  | 数千至上万 tokens（破坏缓存）  | **默认约 180 tokens**（零 MCP，按需 `--with-mcp` 开启 11 工具）      |
| **代码约束**   | 依赖人工抽查       | 依赖 Prompt 提醒，易被忽略     | **实时 Hook 拦截 + 确定性门禁 + Worktree 隔离变异测试**              |
| **跨端记忆**   | 各工具会话互相隔离 | 依赖手写 Markdown，易过期      | **7 端共享本地 SQLite**，历史错误自动提示并可升格为硬规则            |
| **模型适配**   | 无                 | 同一套规则约束所有模型         | **`auto/quiet/strict` 自适应分级** + 云端与本地 Ollama 分流          |
| **Git 侵入面** | 无                 | 数十个提示词模板与冲突索引文件 | **仅 3 项受控路径**：`.lattice/{lattice.yaml, specs/, stream.jsonl}` |

---

## 实际运行示例

以下是 `lt blast`、`lt wave plan` 与 `lt gate --mutate` 在真实仓库中的终端输出：

```text
$ lt blast src/auth/token.mjs#verifyToken
Blast Radius for src/auth/token.mjs#verifyToken (depth=2, impacted=3)
  [hop 1] src/auth/session.mjs <- src/auth/token.mjs (import: verifyToken, issueToken)
  [hop 1] src/routes/login.mjs <- src/auth/token.mjs (import: verifyToken)
  [hop 1/test] test/token.test.mjs <- src/auth/token.mjs (import: verifyToken, issueToken)
  Specs: auth
  Suggested allow: src/auth/session.mjs, src/auth/token.mjs, src/routes/login.mjs, test/token.test.mjs

$ lt wave plan
Wave 1 (2 parallel task(s)):
  ▶ AUTH-ROTATE [L2/ready] Rotate refresh tokens atomically
  ▶ AUTH-RATELIMIT [L1/ready] Add login rate limiter
Wave 2 (1 parallel task(s)):
  · AUTH-AUDIT [L1/ready] Record auth audit trail deps=[AUTH-ROTATE]

$ lt gate AUTH-ROTATE --mutate
PASS gate gate-fe73e714 (2558ms, 0 issue(s), 0 escape(s))
  Mutation Probe: 1/1 killed (100% kill score, sandbox=worktree)
```

---

## 核心能力

- **实时校验与确定性门禁**：在文件修改前后执行规则拦截；`lt gate` 统一执行类型检查、测试、密钥扫描、占位符/跳过测试检测与符号导入校验，支持 `--mutate` 隔离变异测试以验证测试有效性。
- **跨客户端共享记忆与规则沉淀**：7 个客户端共用同一份本地 SQLite 数据库。支持记录项目事实（`lt mem set`）与历史错误经验（`lt mem lesson`），在匹配报错或文件路径时自动注入提示，高频经验可转为 `.lattice/lattice.yaml` 中的确定性规则（`lt mem graduate`）。
- **代码影响面分析与作用域任务**：内置多语言代码索引与依赖追踪（`lt map` / `lt blast`），支持 `tsconfig` 路径别名与 Monorepo，可基于影响面自动生成任务范围（`--from-blast`）。
- **多任务并行调度与模型路由**：通过 `lt route` 一次配置不同复杂度任务使用的模型（支持云端 CLI 与本地 Ollama），使用 `lt wave` 在独立 Git Worktree 中并行执行任务、跨模型审查并按依赖顺序通过 `lt merge-queue` 串行合并。
- **自适应严格度**：`lt mode` 支持 `auto`、`quiet`、`strict` 三种模式。默认 `auto` 模式下，高能力模型保持最小干扰，本地小模型或连续失败时自动收紧校验，高危路径保持基础检查。

## 环境要求与安装

需要 **Node.js ≥ 22.13** 与 **Git**（源码安装另需 `pnpm`）。

### npm（推荐，零运行时依赖）

```bash
npm install -g @yibaiba/lattice
# 或免安装直接体验：
npx @yibaiba/lattice init --auto --dry-run
```

安装后全局可用 `lattice` 与 `lt` 命令。

### macOS / Linux / WSL2（源码安装脚本）

```bash
curl -fsSL https://raw.githubusercontent.com/yibaiba/lattice/main/install.sh | bash
```

### Windows (PowerShell，源码安装脚本)

```powershell
irm https://raw.githubusercontent.com/yibaiba/lattice/main/install.ps1 | iex
```

安装脚本会在 `%LOCALAPPDATA%\lattice\bin` 生成命令垫片并写入当前用户的 `Path`，无需管理员权限。

### 从源码安装

```bash
git clone https://github.com/yibaiba/lattice.git
cd lattice
pnpm install
pnpm build
pnpm link:global
```

可选开启终端自动补全（支持 `zsh`、`bash`、`pwsh`）：

```bash
lt completion zsh
```

## 快速开始

在任意 Git 仓库中初始化：

```bash
cd /path/to/your-repo

# 预览将要创建和修改的文件
lt init --auto --dry-run

# 自动探测已安装的 AI 客户端、技术栈、测试脚本与基础规则
lt init --auto --git-hooks
```

完成初始化后，**日常使用无需记忆 CLI 命令，也无需每次刻意提及 Lattice**。后台 Hook 会在改代码时自动生效，同时安装好的 `AGENTS.md` 与 3 个按需技能（`lattice-spec`、`lattice-dev`、`lattice-audit`）会让 AI 客户端（Antigravity、Codex、Claude Code、Cursor、Pi 等）按你的正常需求意图自动识别并调用对应流程，例如直接说：

- **规划与查影响面**：“帮我规划一下刷新令牌轮换，先查一下会影响哪些文件”
- **拆任务并行执行**：“把前后端这两个互不冲突的模块拆开并行做完再合并”
- **验收与出 PR 描述**：“帮我审查一下刚才的改动、跑一下变异测试并写份 PR 说明”
- **沉淀历史教训**：“记住这个坑，以后类似项目都别再犯”

日常命令行闭环收口为 **3 个高频动词**（AI 会自动调用，人工也随时可用）：

```bash
lt start "Add token rotation"      # 一步创建并领取作用域 L1 任务（也支持传已有任务 ID / --from-diff / --wt）
lt done                            # 一键门禁 + 提交 + 归档规格增量（L1）并保存会话记忆（脏工作区可加 --scoped）
lt undo --apply                    # 一键无损回滚到最近的动手前或绿灯安全快照（不加 --apply 先预览）
```

其他常用入口（本地看板、下一步提示、PR 描述导出）：

```bash
lt next               # 查看当前推荐执行的下一步操作
lt pr --out pr.md     # 导出包含规格变更、门禁与审查记录的 PR 描述
lt ui                 # 启动本地控制台（默认 http://127.0.0.1:4173）
```

## 常用工作流

### 1. 代码影响面分析与任务创建

```bash
# 查看模块关键文件与符号
lt map auth

# 追踪符号引用与跨包影响范围
lt blast src/auth/token.ts#verifyToken

# 基于影响面或当前已有 Git diff 一步建任务并领取
lt start "Add refresh token rotation" --from-blast src/auth/token.ts#verifyToken
lt start "Fix share race condition" --from-diff
lt done --mutate
```

### 2. 项目记忆与错误经验管理

```bash
# 记录项目事实（更新同一 key 时保留历史版本）
lt mem set auth.token "Refresh tokens must be stored in HttpOnly cookies"

# 记录错误经验（遇到对应报错或路径时自动注入提示）
lt mem lesson "Do not run real DB migrations in unit tests" --trigger "migration" --paths "test/**"

# 搜索记忆（支持中英文混合检索）
lt mem search "refresh token"

# 将命中 3 次以上的经验升格为确定性规则
lt mem graduate --apply
```

添加 `--global` 可将经验同步写入 `~/.lattice/brain.sqlite`，在新仓库执行 `lt init --auto` 时按技术栈自动导入。

### 3. 模型路由与多任务并行

```bash
# 配置全局 Worker 与 Reviewer 路由（也可跳过，直接由系统自动探测本机 CLI）
lt route

# 注册本地 Ollama 模型处理 L1 任务
lt route add-driver local-qwen --ollama qwen2.5-coder:14b --set-l1

# 预览无冲突并行计划并执行
lt wave --dry-run
lt wave
```

运行中或中断后的状态管理：

```bash
lt wave status [runId]   # 查看各任务阶段与对应 worktree
lt wave resume [runId]   # 从上次检查点恢复执行
lt wave cancel <runId>   # 停止调度并保留 worktree 现场
```

### 4. 快照与回滚

Lattice 使用独立的 Git 影子引用（`refs/lattice/checkpoints/*`）记录检查点，不污染提交历史且不受 `git gc` 清理影响：

```bash
lt ckpt list
lt diff
lt fork <ckptId> --reason "switch implementation approach"
lt rollback <ckptId> --apply
```

### 5. 严格度切换

```bash
lt mode           # 查看当前模式
lt mode auto      # 默认：按模型能力与近期失败率动态调整
lt mode quiet     # 最小干预（敏感路径保留基础检查）
lt mode strict    # 启用完整门禁与变异检测
```

## 支持的客户端与语言

### 客户端集成

| 客户端              | 集成方式                                                  |
| :------------------ | :-------------------------------------------------------- |
| **Claude Code**     | 生命周期 Hook（含 `PreCompact`）与 3 个按需技能           |
| **Codex CLI**       | `.codex/config.toml`、`.codex/hooks.json` 与 3 个按需技能 |
| **Gemini CLI**      | 生命周期 Hook（含 `PreCompress`）与 3 个按需技能          |
| **Cursor**          | Shell 与文件编辑 Hook、3 个按需技能                       |
| **Pi Coding Agent** | 原生扩展 `.pi/extensions/lattice.ts` 与 `/lattice-*` 命令 |
| **Antigravity**     | 原生工作区插件 `.agents/plugins/lattice/`                 |
| **OpenCode**        | Git `pre-commit` 门禁与 3 个按需技能                      |

默认模式仅加载轻量 Hook 与技能说明（约 180 tokens），不开启 MCP Server。如在无终端的受限客户端中使用，可通过 `lt init --auto --with-mcp` 启用 11 个标准 MCP 工具。

### 语言支持

代码索引、影响面追踪与规则包扫描（`lt pack scan`）支持 TypeScript / JavaScript（含 React、Vue、Svelte、`tsconfig` 路径别名与 Monorepo）、Python、Go、Rust、Java、Kotlin、C#、Ruby、PHP、Dart 与 Swift。外部技能可通过 `lt skill add <path|url>` 安装与管理。

## 目录结构

仓库内目录（仅标注项进入 Git）：

```text
.lattice/
├── lattice.yaml        # 仓库配置：门禁命令、规则、模型模式（纳入 Git）
├── specs/              # 模块规范与任务变更文档（纳入 Git）
├── stream.jsonl        # 追加式事件日志，配置 merge=union（纳入 Git）
└── .local/             # 本地 SQLite 投影库、日志与运行状态（已加入 .gitignore）
```

用户级目录（跨仓库共享）：

```text
~/.lattice/
├── routing.yaml        # 全局模型路由与默认模式
└── brain.sqlite        # 跨仓库经验库
```

### 已有配置无损兼容

在已经存在 `AGENTS.md` 或客户端配置的团队仓库中启用 Lattice，不会覆盖原有内容：

- **`AGENTS.md`**：仅在末尾追加 `<!-- lattice:start --> ... <!-- lattice:end -->` 标记块（7 行），不改动原有文本；`lt uninstall` 会精准移除该标记块并完整还原原文件。
- **已有技能与插件**：Lattice 仅写入独立命名空间（`lattice-spec` / `lattice-dev` / `lattice-audit` 与 `.agents/plugins/lattice/`），不触碰仓库中其他技能或插件。
- **客户端与 Git Hook 配置**：对 `.codex/`、`.claude/`、`.gemini/` 与 `.git/hooks/pre-commit` 采用增量合并，卸载时仅摘除 Lattice 写入的条目。
- **本地隔离模式**：如不希望将事件流纳入仓库 Git，初始化时可指定 `lt init --auto --sync-mode local`，并先用 `--dry-run` 预览所有变更路径。

## 维护与卸载

```bash
lt doctor --fix                  # 检查并修复配置、事件同步、孤立 worktree 及 AGENTS.md 冗余规则
npm i -g @yibaiba/lattice@latest # 通过 npm 更新全局 CLI（脚本安装请使用 lt self-update）
lt upgrade                       # 更新当前仓库的托管 Hook 与技能文件
lt uninstall                     # 仅移除 Lattice 写入的配置片段，不改动仓库其他文件
```

## 附录

<details>
<summary>命令速查</summary>

| 分类         | 命令                                                                                                                  | 说明                                       |
| :----------- | :-------------------------------------------------------------------------------------------------------------------- | :----------------------------------------- |
| **基础**     | `lt init`, `lt next`, `lt status [--all]`, `lt gate`, `lt explain [--pr]`, `lt pr`, `lt ui`                           | 初始化、状态引导、门禁校验、PR 导出与看板  |
| **规范**     | `lt spec init\|list\|show\|sync\|validate\|ready\|blast\|stale`                                                       | 模块基线规范与变更校验                     |
| **任务编排** | `lt task create\|list\|ready\|show\|claim\|step\|release\|cancel\|reap`, `lt plan apply`, `lt wave`, `lt merge-queue` | 任务生命周期、YAML DAG、并行波次与串行合并 |
| **审查交付** | `lt submit`, `lt review`, `lt verify`, `lt relay --to <client>`, `lt arena run\|pick`, `lt archive`                   | 审查、验证、跨模型交接、多模型对照与归档   |
| **代码日志** | `lt map`, `lt slice`, `lt blast`, `lt run <cmd>`, `lt log search\|read`                                               | 代码地图、切片、影响面与 FTS5 日志检索     |
| **记忆**     | `lt mem set\|facts\|search\|timeline\|get\|export\|lesson\|graduate\|inoculate\|compact`                              | 事实记录、经验规则、跨仓同步与定期压缩     |
| **配置扩展** | `lt mode`, `lt route`, `lt brief`, `lt gate list\|add\|rm`, `lt pack`, `lt skill`                                     | 严格度、路由、上下文简报、规则包与技能管理 |
| **工作区**   | `lt wt create\|list\|clean`, `lt lock`, `lt ckpt`, `lt diff`, `lt replay`, `lt fork`, `lt rollback`                   | Worktree、文件租约、检查点与回放           |
| **诊断运维** | `lt doctor`, `lt stats [--by-model]`, `lt sync`, `lt hook test`, `lt mcp`, `lt completion`                            | 自检、按模型统计、事件同步与 Hook 调试     |

完整参数可通过 `lt <command> --help` 查看。

</details>

<details>
<summary>运行约束、冲突处理与异常恢复</summary>

- **中断恢复**：`lt wave` 中断后可执行 `lt wave status [runId]` 查看状态，并用 `lt wave resume [runId]` 从最近检查点继续。若外部模型调用结果未知，应先检查对应 worktree 的 `git status`、日志与 `lt replay <taskId>`，再决定继续或手动完成。
- **合并冲突**：当某个任务分支发生冲突时，`lt wave` 以退出码 `1` 返回并标记 `merge_failed`。依赖该分支的任务会暂停等待，独立任务不受影响。可通过 `lt wave plan` 与 `lt merge-queue --dry-run` 查看队列状态；在对应 worktree 解决冲突后，依次执行 `lt merge-queue` 与 `lt wave`。
- **工作区边界**：Worker 需自行提交改动；若复用 worktree 时存在未提交变更，`lt wave` 会中止启动并输出路径，不会自动提交或覆盖用户改动。`lt merge-queue` 要求主工作树已检出目标分支，不会隐式切换分支。
- **版本绑定审批**：L2 任务的 Review/Verify 审批绑定于提交时的代码版本。无冲突的纯 Rebase 仅在变更路径、文件权限及前后 Git 对象完全一致时沿用审批；发生冲突解决或代码修改后需按 `lt next` 提示重新门禁、提交与审查。
- **非代码任务**：调研类任务可使用 `--delivery research`（要求提交报告文件）；纯验收任务可使用 `--delivery verification` 并配置可执行的 `--ac` 命令。
- **临时放行**：需要绕过 Hook 时可设置 `LATTICE_BYPASS=1` 或 `LATTICE_HOOK_MODE=warn`。所有放行均会记入事件流并在 `lt explain` / `lt pr` 中展示。
- **事件同步与重建**：`lt sync --check` 用于核对本地 SQLite 与 `.lattice/stream.jsonl` 一致性，`lt sync` 用于发布待同步事件并回放增量。仅在核对并备份历史重写记录后执行 `lt sync --rebuild`。

</details>

<details>
<summary>性能与可靠性基准</summary>

以下数据在临时仓库（10,000 Git 文件、10,000 任务、10,000 会话、100,000 日志行、100,000 状态事件，Node v24）下实测得到：

| 测试项                            | 实测结果                       | 复现命令                     |
| :-------------------------------- | :----------------------------- | :--------------------------- |
| 单条任务/状态查询（1 万条）       | P50 `0.08 ms`                  | `pnpm run bench:reliability` |
| FTS5 检索（1 万任务 / 10 万日志） | P50 `0.03 ms`                  | `pnpm run bench:reliability` |
| Hook 引擎热路径                   | P50 `1.78 ms`（0 失败）        | `pnpm run bench:reliability` |
| 10 万事件全量重建 SQLite          | 约 `7 s`（6 表摘要校验通过）   | `pnpm run bench:reliability` |
| 多进程并发认领压力测试            | `100 / 100` 轮通过（无双认领） | `pnpm run test:claims`       |
| 本地完整 CI 测试                  | `48` 文件 / `258` 用例全部通过 | `pnpm run ci:local`          |

执行 `pnpm build && pnpm --silent bench:reliability` 可输出完整 JSON 指标（含空 Node 与 Hook bundle 冷启动对照）；追加 `--active` 可测试 10,000 任务含 1,000 个活跃认领的场景。

</details>

## 许可证

MIT
