# Lattice

> **下一代零膨胀 AI 编程工程护栏** —— OpenSpec 活体规范、7 端统一实时 Hook、反偷懒与定向微变异门禁、AutoDream 跨端记忆、跨模型无头接力/竞速与零依赖本地战情室。

[English Documentation (README.md)](./README.md)

---

## 为什么做 Lattice？

Trellis 等传统 AI 规范框架存在模板膨胀、数十个提示词文件污染 Git、多秒级慢 Hook、缺乏防幻觉/防偷懒硬门禁等痛点。Lattice 从第一性原理重新设计：

| 维度                    | 传统工具（如 Trellis）                  | **Lattice**                                                                                                       |
| :---------------------- | :-------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| **Git 污染面**          | 大量模板目录、`index.md` 频繁合并冲突   | **仅 3 项进 Git**：`.lattice/{lattice.yaml, specs/, stream.jsonl}`（`merge=union` 零冲突）                        |
| **运行与存储**          | Python 依赖或原生编译 SQLite 易报错     | **纯 TypeScript（Node ≥ 22.13）** + 原生内置 `node:sqlite` WAL & FTS5                                             |
| **工具与提示面**        | 10+ 命令与冗长工具定义破坏 Prompt Cache | **默认零 MCP 全渐进加载（常驻 ~180 tokens：Hooks + 3 Skills + CLI）**，受限客户端可按需 `--with-mcp` 开启 11 工具 |
| **专治模型偷懒/假测试** | 靠文字叮嘱，Gemini 等模型经常无视       | **写前实时拦断 + 符号级防幻觉导入探针 + Detached Worktree 隔离微变异探针（`lt gate --mutate`）**                  |
| **跨端记忆互通**        | 各客户端隔离，切窗口就失忆              | **7 大客户端共享同一套 SQLite + `stream.jsonl` + `~/.lattice/brain.sqlite` 跨仓大脑**                             |
| **Hook 性能**           | 脚本冷启动动辄数秒                      | **esbuild 单文件极速快路径**（引擎 ~13ms，附加 JS 开销 ~25ms）                                                    |

---

## 7 大 AI 客户端全原生接入

- **Claude Code**：`.claude/settings.json` 全周期 Hook（含 `PreCompact`）+ `.mcp.json` + 3 Skills
- **Antigravity (AGY)**：官方标准工作区插件 `.agents/plugins/lattice/` + 严格 camelCase `protojson` Hook（`PostToolUse → PreInvocation` 队列接力不覆写输出）
- **Gemini CLI**：`.gemini/settings.json`（含 `PreCompress` 压缩前快照 + `startup/resume/clear`）+ 纯 JSON 合规输出
- **Codex CLI**：`.codex/config.toml` + `.codex/hooks.json` + 3 Skills
- **Pi Coding Agent**：零依赖原生扩展 `.pi/extensions/lattice.ts`（含原生 `pi.registerTool`、`session_before_compact/tree` 快照重注、`/lattice-*` TUI 命令）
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

`lt init --auto` 会自动探测本机已安装的 AI 客户端、识别项目脚本与 Monorepo 包结构，并自动从个人跨仓大脑 `~/.lattice/brain.sqlite` 接种匹配技术栈的历史避坑疫苗：

```bash
cd /path/to/your-repo
lt init --auto --dry-run                             # 先预览，不改任何文件
lt init --auto --git-hooks --pack ts-esm-strict      # 默认零 MCP 纯渐进模式（常驻 ~180 tokens，0 常驻进程）
# 如在无终端/受限客户端需要 11 个 MCP 工具，显式加 --with-mcp：
lt init --auto --with-mcp --all --git-hooks --pack nestjs-layered -u your-name
lt doctor
```

随时无痕卸载（精准还原 `AGENTS.md` 与客户端配置中的 Lattice 片段）：

```bash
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
lt task create "新增令牌轮换" --rigor L2 --domain auth \
  --goal "实现原子级 refresh token 轮换" \
  --allow "src/auth/**" --strict \
  --step "实现 rotateToken" --step "补充单测" \
  --ac "AC-1:轮换测试通过::pnpm test" \
  --context-common "src/auth/token.ts#verifyToken"
lt spec validate <taskId>
lt spec ready <taskId>

# 4. 认领实现（Hook 全程实时护航），跑 7 合 1 门禁 + 隔离微变异探针抓假测试
lt task claim <taskId>
lt task step <taskId> S1
lt gate <taskId> --mutate

# 5. 生成意图级 PR 审查简报、跨模型独立 Review、归档合并 Delta 到 Living Spec
lt explain <taskId>
lt relay <taskId> --to claude --mode review
lt archive <taskId>

# 6. 打开零依赖本地战情室（http://127.0.0.1:4173），多仓库切换 + 页面一键审批/分叉/晋升硬规则
lt ui
```

---

## 常用进阶命令

- **零心智负担副驾驶与自愈**：`lt next`（一眼告诉你当下最该跑哪条命令）、`lt doctor --fix`（自动修复 `.gitignore`/`.gitattributes`、同步事件流、清理孤立 worktree 与 Checkpoint GC ref）
- **黑匣子回放 & GC 安全时间旅行**：`lt ckpt [--list|prune]`（锚定 `refs/lattice/checkpoints/*` 防 `git gc` 回收）、`lt replay [taskId]` / `lt fork <checkpointId> --reason "换方案避免死循环"`
- **多模型并行隔离竞速**：`lt arena run <taskId> --models claude,codex [--concurrency 2] --mutate` → `lt arena pick <taskId> <winner>`
- **多任务 DAG 自愈波次编排与智能合并队列**：`lt plan apply <plan.yaml>`（批量建图 + 环检测）、`lt wave plan|run --max-repair-rounds 2 --auto-merge`（冲突感知多 Worktree 并发调度 + 门禁/审校打回自动修复循环 + 实时流日志）、`lt merge-queue [--resolve-with <client>]`（串行 Rebase + 可选隔离冲突自解 + 整合复跑门禁）、`lt task release|reap`
- **图感知定位 & 审计 Trailers**：`lt map [query]`（基于 `repo_edges` 的 Personalized PageRank 自动聚焦当前任务邻域）、`lt explain [id] --trailers`（输出可验证 Git Commit 审计 Trailers）
- **记忆 3 层渐进检索（FTS5 + 中文双通道 + 可选纯 JS 向量 RRF）& AutoDream**：`lt mem search/timeline/get`、`lt mem set key value`、`lt mem export`、`lt mem compact [--llm]`、`lt mem graduate --apply`（日志与 Hook 遥测入库前自动密钥脱敏，并发锁保护 + byte-offset 增量同步）
- **模型质量 & 成本 ROI 遥测雷达 & 战情室 v2**：`lt stats --by-model`（按模型族统计拦截、幻觉、Tokens 与美元成本）、`lt ui`（`fs.watch` 事件驱动 SSE、行级 Diff 评论打回与实时 Worker 日志流）
- **团队规则包**：`lt pack list` / `lt pack apply nestjs-layered`（支持自定义 `.lattice/packs/*.yaml`）

## 开源协议

MIT
