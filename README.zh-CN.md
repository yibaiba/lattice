# Lattice

> **给你的 AI 编程工具装上「安全护栏 + 跨端记忆 + 任务编排」** —— 适配 Claude Code、Codex、Cursor、Pi、Gemini CLI、Antigravity 与 OpenCode；不堆提示词、不污染 Git、默认零 MCP。

[English](./README.md) | **简体中文**

---

## Lattice 解决什么问题？

用 AI 写代码久了，基本都会遇到这 4 个头疼事：

1. **AI 偷懒、乱改文件、写假测试**
   比如顺手留下 `// ... existing code`、把报错的断言删掉、给测试加 `.skip()`、或者编造不存在的 `import`。
   → **Lattice 的做法**：每次改文件实时拦阻，再配合一条 `lt gate` 跑完类型、测试、密钥、偷懒、导入检查；加上 `--mutate` 还能自动故意改坏一行代码，专门抓“怎么改都能过”的水单测。

2. **换个工具或新开对话就彻底失忆**
   昨天刚踩过的坑今天又踩；在 Claude Code 干到一半切去 Codex 或 Cursor，背景全丢。
   → **Lattice 的做法**：7 个 AI 客户端共用同一个本地数据库。踩过的坑记成「避坑疫苗」，下次遇到同类报错或改到同一批文件时自动弹出提醒；反复踩中 3 次，一键升格成硬规则。

3. **强模型被唠叨降智，小模型不盯紧就放飞**
   一份死板的 `AGENTS.md` 往往两头不讨好：顶级模型嫌烦反而变笨，本地小模型又不看文字叮嘱。
   → **Lattice 的做法**：自动识别当前模型强弱与历史表现。强模型默认安静不打扰；本地小模型或连续出错时自动收紧护栏，并提前把相关代码切片打包好（`lt brief`）喂给它。

4. **需求一多就乱，想并行开干怕撞车**
   → **Lattice 的做法**：把任务拆分好范围和验收标准后，一条 `lt wave` 自动开多个隔离 Git Worktree 并行干活，做完自动交由另一个模型 Review、失败自动打回修复，最后按依赖顺序安全合并。

---

## 30 秒上手

### 1. 安装（需要 Node ≥ 22.13、Git、pnpm，纯 TypeScript 零 Python 依赖）

**macOS / Linux / WSL2：**

```bash
curl -fsSL https://raw.githubusercontent.com/yibaiba/lattice/main/install.sh | bash
```

**Windows（PowerShell，无需管理员权限）：**

```powershell
irm https://raw.githubusercontent.com/yibaiba/lattice/main/install.ps1 | iex
```

<details>
<summary>其他安装方式：从源码克隆 & 开启终端命令补全</summary>

```bash
# 从源码安装并全局注册 `lattice` / `lt`
git clone https://github.com/yibaiba/lattice.git
cd lattice
pnpm install
pnpm build
pnpm link:global

# 可选：开启命令行 Tab 自动补全（zsh / bash / pwsh）
lt completion zsh   # 按提示加入 ~/.zshrc
```

</details>

### 2. 在你的项目里启用（无损、可预览、可随时彻底卸载）

```bash
cd /path/to/your-project

# 先看一眼会改动什么，不写任何文件
lt init --auto --dry-run

# 一键初始化：自动识别本机 AI 工具、项目语言/脚本、扫描规则包
lt init --auto --git-hooks
```

> **它不会把你的仓库搞乱**：真正进 Git 的只有 `.lattice/` 下的 3 个核心文件/目录（`lattice.yaml` 配置、`specs/` 需求文档、`stream.jsonl` 合并零冲突的事件流）。本地数据库、日志和缓存全部自动进 `.gitignore`。

---

## 平时 90% 的场景，只用这 4 条命令

平时你在 Claude Code / Codex / Cursor / Pi 里正常对话写代码时，**Hook 已经在后台自动护航了**。需要自己动手时，记住这 4 条就够用：

| 命令      | 什么时候用                                                                       |
| :-------- | :------------------------------------------------------------------------------- |
| `lt next` | **不知道下一步干嘛时** —— 自动告诉你当前最优先要跑的一条命令                     |
| `lt gate` | **改完代码提交前** —— 一键跑完整校验（加 `--mutate` 可抓假测试）                 |
| `lt pr`   | **准备提 PR 时** —— 自动生成带需求变更、门禁结果与审查记录的 PR 描述             |
| `lt ui`   | **想看全局进度时** —— 打开本地网页看板（`http://127.0.0.1:4173`），看 Diff、日志 |

---

## 4 个最常用的真实工作流

### 场景 1：改老代码前先看影响面，防止改坏别处

```bash
# 1. 看看和 auth 相关的核心文件与符号
lt map auth

# 2. 查改 verifyToken 会波及哪些文件（支持 TS/JS 路径别名、Monorepo 与 10+ 种语言）
lt blast src/auth/token.ts#verifyToken

# 3. 直接按影响面建任务（自动填好允许修改的文件范围和上下文）
lt task create "新增刷新令牌轮换" --from-blast src/auth/token.ts#verifyToken

# 4. 认领开干 → 跑门禁抓假测试 → 导出 PR 描述
lt task claim <taskId>
lt gate <taskId> --mutate
lt pr <taskId> --out pr.md
```

### 场景 2：让 AI 记住项目约定，同一个坑绝不踩第二次

```bash
# 钉住一条项目事实（以后更新会自动替换旧结论，同时保留历史）
lt mem set auth.token "刷新令牌必须放 HttpOnly Cookie，禁止存 localStorage"

# 记录一条「避坑疫苗」：以后遇到同类报错或改到对应目录时自动提醒 AI
lt mem lesson "单测里禁止执行真实数据库迁移" --trigger "migration" --paths "test/**"

# 随时搜记忆（支持中英文混合检索）
lt mem search "刷新令牌"

# 某个坑反复命中 3 次后，一键升格为硬拦截规则
lt mem graduate --apply
```

> 加上 `--global` 还能存进你的个人跨仓记忆库（`~/.lattice/brain.sqlite`），以后在新项目跑 `lt init --auto` 时自动按技术栈接种。

### 场景 3：多任务并行跑（支持混用云端模型 + 本地 Ollama）

只要全局配一次你习惯用的模型分工，以后在任何仓库都只需要敲 `lt wave`：

```bash
# 1. 首次配路由（交互向导，不配也会自动探测本机已安装的 AI CLI）
lt route

# 可选：把本地 Ollama 模型挂进来跑简单任务（L1），复杂任务留给强模型（L2）
lt route add-driver local-qwen --ollama qwen2.5-coder:14b --set-l1

# 2. 预览哪些任务可以无冲突并行，确认后一键开跑
lt wave --dry-run
lt wave
```

跑的过程中可以随时查看或接管：

```bash
lt wave status      # 查看各并行任务的当前阶段与 worktree
lt wave resume      # 中断或断电后，从上次检查点接着跑
lt wave cancel <id> # 停止调度并保留现场供排查
```

### 场景 4：大胆试错，改崩了一秒时光倒流

Lattice 会在后台静默打 Git 影子快照（不污染你的提交历史，也不会被 `git gc` 清掉）：

```bash
lt ckpt list                                       # 查看快照点
lt diff                                            # 对比当前改动
lt fork <ckptId> --reason "换一种实现思路"          # 留存失败记录并切回重来
lt rollback <ckptId> --apply                       # 一键回滚到指定快照
```

---

## 支持哪些 AI 工具和语言？

**7 大 AI 客户端开箱即用，共用同一份任务和记忆：**

| 客户端              | 接入方式                                                  | 默认占用            |
| :------------------ | :-------------------------------------------------------- | :------------------ |
| **Claude Code**     | 全周期 Hook（含上下文压缩前快照）+ 3 个按需技能           | ~180 tokens，零 MCP |
| **Codex CLI**       | `.codex/config.toml` + `.codex/hooks.json` + 3 个技能     | ~180 tokens，零 MCP |
| **Gemini CLI**      | 全周期 Hook（含 `PreCompress`）+ 3 个技能                 | ~180 tokens，零 MCP |
| **Cursor**          | 编辑/命令 Hook + 3 个技能                                 | ~180 tokens，零 MCP |
| **Pi Coding Agent** | 原生 `.pi/extensions/lattice.ts` 扩展 + `/lattice-*` 命令 | ~180 tokens，零 MCP |
| **Antigravity**     | 原生工作区插件 `.agents/plugins/lattice/`                 | ~180 tokens，零 MCP |
| **OpenCode**        | Git 预提交门禁 + 3 个技能                                 | ~180 tokens，零 MCP |

> **为什么默认不装 MCP？** 很多工具一上来塞几十个 MCP schema，白白吃掉上下文并破坏 Prompt Cache。Lattice 默认只用极轻量的 Hook + CLI + 3 个按需技能；只有在无终端的受限客户端里，再加 `--with-mcp` 按需开启 11 个 MCP 工具。

**代码分析与规则包覆盖 10+ 种主流技术栈**：TypeScript / JavaScript（含 React、Vue、Svelte 与 `tsconfig` 路径别名/Monorepo）、Python、Go、Rust、Java、Kotlin、C#、Ruby、PHP、Dart、Swift。运行 `lt pack scan` 可自动为当前仓库生成配套规则，也支持用 `lt skill add <路径或URL>` 插拔外部技能。

---

## 为什么它不会把强模型搞蠢？

不同模型脾气不一样，Lattice 提供自适应模式切换（默认 `auto`）：

```bash
lt mode           # 查看当前严格度
lt mode auto      # 默认：强模型安静放手，弱模型或连错 2 次自动收紧护栏
lt mode quiet     # 强制安静模式（高危路径仍保留底线保护）
lt mode strict    # 强制严格模式（全量护栏 + 变异检测）
```

同时运行 `lt doctor` 还会帮你体检项目里的 `AGENTS.md` / `CLAUDE.md`，标出过长、重复或容易让强模型降智的冗余提示。

---

## 日常维护、升级与无痕卸载

```bash
lt doctor --fix   # 体检并自动修复配置、事件同步、孤立 worktree、冗余 AGENTS.md
lt self-update    # 更新本机全局 Lattice（加 --check 先检查新版本）
lt upgrade        # 刷新当前仓库里的托管 hooks 与 skills
lt uninstall      # 精准清除 Lattice 片段，不破坏你原有的配置和代码
```

---

## 进阶参考（按需展开）

<details>
<summary>完整命令速查表</summary>

| 分组           | 常用命令                                                                                                              | 说明                                       |
| :------------- | :-------------------------------------------------------------------------------------------------------------------- | :----------------------------------------- |
| **日常高频**   | `lt init`, `lt next`, `lt status [--all]`, `lt gate`, `lt explain [--pr]`, `lt pr`, `lt ui`                           | 覆盖 90% 日常操作                          |
| **需求与规划** | `lt spec init\|list\|show\|sync\|validate\|ready\|blast\|stale`                                                       | 活体需求文档与变更校验                     |
| **任务与编排** | `lt task create\|list\|ready\|show\|claim\|step\|release\|cancel\|reap`, `lt plan apply`, `lt wave`, `lt merge-queue` | 单任务、YAML 批量 DAG、并行波次与串行合并  |
| **审查与交接** | `lt submit`, `lt review`, `lt verify`, `lt relay --to <client>`, `lt arena run\|pick`, `lt archive`                   | 独立 Review、跨模型交接、多模型同题竞速    |
| **代码与日志** | `lt map`, `lt slice`, `lt blast`, `lt run <cmd>`, `lt log search\|read`                                               | 符号地图、切片、影响面、脱敏日志全文检索   |
| **记忆系统**   | `lt mem set\|facts\|search\|timeline\|get\|export\|lesson\|graduate\|inoculate\|compact`                              | 事实记忆、避坑疫苗、跨仓接种与自动整理     |
| **护栏与模型** | `lt mode`, `lt route`, `lt brief`, `lt gate list\|add\|rm`, `lt pack`, `lt skill`                                     | 严格度、模型路由、开卷包、规则包、外置技能 |
| **工作树回溯** | `lt wt create\|list\|clean`, `lt lock`, `lt ckpt`, `lt diff`, `lt replay`, `lt fork`, `lt rollback`                   | 隔离目录、文件租约、影子快照与时间旅行     |
| **运维与调试** | `lt doctor`, `lt stats [--by-model]`, `lt sync`, `lt hook test`, `lt mcp`, `lt completion`                            | 健康体检、模型成本统计、Hook 演练          |

运行 `lt <命令> --help` 可查看每个命令的全部参数。

</details>

<details>
<summary>并行合并、崩溃恢复与安全边界（遇到异常看这里）</summary>

- **Wave 中途断了怎么办？**
  用 `lt wave status` 查看每个任务停在哪一步，直接运行 `lt wave resume` 即可从检查点续跑。如果某个外部模型调用结果不明，先核对对应 worktree 的 `git status`、日志与 `lt replay <taskId>` 再手动推进。
- **合并冲突怎么办？**
  某个任务分支冲突时，`lt wave` 会返回退出码 1 并报告 `merge_failed`：依赖它的后续任务会暂停等待，互不相关的任务照常跑。用 `lt wave plan` 查看等待状态、`lt merge-queue --dry-run` 预览队列；去对应 worktree 解完冲突后，依次运行 `lt merge-queue` 和 `lt wave`。
- **不会偷偷替你乱 commit，也不会切你的主分支**
  Wave 启动前如果发现 worktree 里有你没提交的手工改动，会立刻停下来报路径并保留现场；`merge-queue` 要求主工作树已经切好目标分支，绝不会擅自替你 `git checkout`。
- **审批严格绑定版本**
  L2 任务的 Review/Verify 审批绑定到当时提交的代码版本。无冲突的纯 Rebase 如果改动内容完全一致会自动沿用审批；一旦解冲突或改了代码，按 `lt next` 提示重跑门禁和审查即可。
- **支持非代码交付任务**
  纯调研报告用 `--delivery research`（提交报告文件），纯验收任务用 `--delivery verification`（配好可执行的 `--ac` 校验命令）。
- **紧急放行（可审计）**
  特殊情况下可用 `LATTICE_BYPASS=1` 或 `LATTICE_HOOK_MODE=warn` 临时放行 Hook，放行记录会写入事件流并在 `lt explain` / `lt pr` 里明确标出。
- **数据同步与自愈**
  用 `lt sync --check` 核对本地 SQLite 投影与 `.lattice/stream.jsonl` 事件流是否一致；用 `lt sync` 补齐未发布事件；仅在排查并备份完事件历史重写后，再执行 `lt sync --rebuild`。

</details>

<details>
<summary>性能与可靠性实测数据（可本地一键复现）</summary>

在 10,000 个 Git 文件、10,000 条任务、10,000 条会话、100,000 条日志行与 100,000 条状态事件的压测环境下（Node v24）：

| 实测项                                | 结果                                   | 复现命令                     |
| :------------------------------------ | :------------------------------------- | :--------------------------- |
| 单条任务/状态查询（1 万条规模）       | P50 **0.08 ms**                        | `pnpm run bench:reliability` |
| FTS5 全文检索（1 万任务 / 10 万日志） | P50 **0.03 ms**                        | `pnpm run bench:reliability` |
| Hook 引擎热路径耗时                   | P50 **1.78 ms**（零丢失、零脏状态）    | `pnpm run bench:reliability` |
| 10 万条事件从零全量重建 SQLite        | **~7 秒**（6 张核心表校验摘要全一致）  | `pnpm run bench:reliability` |
| 多进程并发抢占认领压力测试            | **100 / 100 轮零双认领**               | `pnpm run test:claims`       |
| 本地完整 CI 套件                      | **48 个测试文件 / 258 条用例全部通过** | `pnpm run ci:local`          |

> 完整冷启动指标（含空 Node 进程与 Hook bundle 导入对照）可通过 `pnpm build && pnpm --silent bench:reliability` 输出 JSON 查看；加 `--active` 可改测 10,000 任务含 1,000 个活跃认领的场景。

</details>

---

## 开源协议

MIT
