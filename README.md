# agent-world (`agy-world` & `codex-world`)

一套共享内核、**零第三方 npm 依赖**的本地多 Agent OneBot v11 QQ 桥接器与记忆/协作引擎，直接由 Node.js 24 原生运行 TypeScript。

本仓库同时包含：

- **`agy-world`**：Google Antigravity（AGY / Gemini）独立 QQ 世界入口，支持 CLI 持久化家会话、桌面端主对话直连、桌面私密模式与记忆室。
- **`codex-world`**：OpenAI Codex（GPT）独立 QQ 世界入口，支持 `codex exec` / `resume` 持久化家会话、独立记忆室 MCP 与可选的桌面排队实验适配器。
- **`plugins/agy-world/`**：Antigravity 侧边栏控制台插件，同时管理 **AGY World** 与 **Codex World** 的启停、配置、日志、桌面直连与私密模式开关。
- **可选联动 `dsh-world`**：通过四人群、共享会议室与自由聊天模式与 [`dsh-world`](https://github.com/chenkezhen480/dsh-world)（DeepSeek Harness）零改造互通。

---

## 致谢 / Acknowledgements

本项目的设计与实现深受 **[`dsh-world`](https://github.com/chenkezhen480/dsh-world)**（作者：**[@chenkezhen480](https://github.com/chenkezhen480)**）的启发，在此特别感谢作者的开源贡献！

具体借鉴与致敬的思路包括：

- 原生 QQ 通道层设计（防回流、攒句防抖、串行出站队列、CQ 转义、图片与文件处理）；
- 持久化「家会话」与跨会话记忆室（`room/` 笔记、`日记/`、`archive.sqlite` SQLite 归档检索）；
- 与 `dsh-world` 的群白名单与 `@` 触发机制直接配合，实现多 Agent 同群协作。

---

## 核心特性

| 模块 | 说明 |
| --- | --- |
| **双独立 QQ 入口** | `agy-world` 与 `codex-world` 共享 OneBot v11 内核，各自绑定独立 QQ 号与 WebSocket 通道（兼容 SnowLuma / NapCat / Lagrange 等） |
| **持久化家会话** | 首条消息自动建会话并持久化，后续自动续聊；支持攒句防抖、串行发送、慢响应提醒、本地图片识别与文件/图片回发（`[[file:...]]` / `[[img:...]]`） |
| **桌面直连与私密模式** | `agy-world` 可将 QQ 私聊实时投递进 Antigravity 桌面主对话；开启私密模式后，入站正文落盘本地临时文件、出站仅走 `qq_reply` 工具，主界面气泡只留简短暗号 |
| **独立记忆室 + MCP** | 每个 Agent 拥有隔离的 `worlds/<agent>/room/` 与 `archive.sqlite`（支持 `privacy=1` 标记），并共享公共白板 `worlds/shared/备忘.md`。同时提供 AGY 插件版 MCP 与独立的 `src/mcp/codex-memory-mcp.mjs` |
| **多 Agent 群聊与会议室** | 支持四人群（主人 + AGY + Codex + 可选 DSH）自由聊天、独立盲答草稿、公开辩论与随时「停」熔断，默认关闭、按需启用 |
| **自动研发协作（实验）** | `src/devloop/` 提供基于 SQLite 状态机与外置固定回归门禁的离线开发—门禁—独立评审闭环框架 |
| **侧边栏控制台插件** | `plugins/agy-world/` 在 Antigravity 侧栏同时提供 **🐱 AGY World** 与 **⚡ Codex World** 管理面板 |

---

## 快速开始

### 1. 环境准备

- **Node.js >= 24**（项目零 npm 依赖，无需 `npm install`）
- **Windows PowerShell**（启动脚本为 `.ps1`，核心 Node 代码跨平台）
- **OneBot v11 网关**（如 SnowLuma、NapCat、Lagrange 等），为 AGY 与 Codex 各准备一个独立的 WebSocket 端口与 `accessToken`
- 至少安装并登录其一：
  - `agy` CLI（Antigravity CLI）
  - `codex` CLI（OpenAI Codex CLI）

### 2. 配置 `config.local.json`

复制模板文件：

```powershell
Copy-Item config.example.json config.local.json
```

编辑 `config.local.json`（已被 `.gitignore` 忽略，**切勿提交到仓库**）：

- `ownerQQ`：你的主人 QQ 号（**必填**，仅放行主人私聊；非主人与未开启的群聊默认静默拦截）。
- `agents.agy` / `agents.codex`：
  - 方式 A：直接填写 `wsUrl`（如 `ws://127.0.0.1:3004`）和 `accessToken`；
  - 方式 B：留空 `wsUrl` / `accessToken`，填写 `snowlumaConfigPath` 指向你的 OneBot JSON 配置文件，启动时自动读取。
  - `defaultCwd`：默认工作目录（留空则使用仓库根目录）。
- `meeting`：四人群 / 共享会议室 / 自由聊天配置，默认 `enabled: false`。

### 3. 自检与启动

```powershell
# 环境与配置自检
.\start.ps1 -Check

# 同时启动 agy-world + codex-world
.\start.ps1

# 仅启动 agy-world
.\agy-world.ps1

# 仅启动 codex-world
.\codex-world.ps1
```

也可以直接用 Node 运行：

```powershell
node src/index.ts --check
node src/index.ts --only agy
node src/index.ts --only codex
```

### 4. 安装 Antigravity 侧边栏插件（可选）

将仓库内的 `plugins/agy-world/` 复制或链接到 Antigravity 插件目录（`~/.gemini/config/plugins/agy-world`），若仓库不在默认路径，设置环境变量：

```powershell
$env:AGENT_WORLD_ROOT = '你的 agent-world 仓库绝对路径'
```

### 5. 为 Codex 挂载记忆室 MCP（可选）

在你的 Codex MCP 配置中注册 `src/mcp/codex-memory-mcp.mjs`，并传入环境变量 `AGENT_WORLD_ROOT` 指向本仓库根目录，即可获得 `memory_brief`、`memory_search`、`memory_read`、`memory_write`、`memory_append_diary` 五个工具。

---

## QQ 快捷指令

### 主人私聊指令

| 指令 | 说明 |
| --- | --- |
| `/help` | 查看指令列表 |
| `/status` | 查看当前绑定会话 ID、模式、模型、工作目录、排队及私密模式状态 |
| `/new [首句]` | 开启新的持久化家会话（可附带首句直接发送） |
| `/resume <id>` | 绑定到指定的历史会话 ID 继续对话 |
| `/stop [clear]` | 中断当前任务（加 `clear` 同时清空排队） |
| `/cd <目录>` | 切换当前工作目录 |
| `/mode <模式>` | 切换权限模式（AGY: `auto`/`accept-edits`/`plan`；Codex: `read-only`/`workspace-write`） |
| `/model <名> [effort]` | 切换模型（Codex 可附带 reasoning effort） |
| `/send <路径>` | 发送本机文件到主人 QQ |
| `/privacy <on\|off>`（`/私密 开\|关`） | 开关 AGY 桌面直连私密模式 |
| `/recall <关键词>`（`/记忆 <关键词>`） | 检索当前 Agent 的记忆室与历史归档 |

### 群聊 / 共享会议室 / 自由聊天（需开启 `meeting.enabled`）

| 指令 | 说明 |
| --- | --- |
| `@成员 <消息>` | 定向唤醒群内对应 Agent |
| `/开会 <议题>` | 开启共享会议室（第 1 轮隔离盲答 → 收齐公开 → 自由辩论） |
| `/散会` | 结束当前会议并归档纪要 |
| `/自由聊天 [热度]` / `/安静` | 开关自由聊天模式（受单轮、单成员、总次数与超时熔断约束） |
| `停` / `/stop` | 群主随时一票喊停并拦截迟到消息 |

---

## 运行测试

```powershell
node --no-warnings --test tests/*.test.ts
```

所有测试均在临时目录、临时 SQLite 与模拟传输下运行，不会改动线上配置或真实聊天数据。

---

## 目录结构

```text
agent-world/
├── src/
│   ├── adapters/        # AGY / Codex CLI 适配器与实验性 desktop-queue
│   ├── core/            # OneBot v11 内核、攒句、出站队列、中继、命令、记忆库
│   ├── devloop/         # 自动研发协作状态机与门禁框架（实验）
│   ├── mcp/             # Codex 独立记忆室 MCP Server
│   └── meeting/         # 四人群路由、守卫、主持人、盲答与自由聊天
├── plugins/agy-world/   # Antigravity 侧边栏控制台插件（管理 AGY & Codex）
├── tests/               # 单元测试与离线回归测试
├── config.example.json  # 配置模板
├── start.ps1 / agy-world.ps1 / codex-world.ps1
└── LICENSE              # MIT
```

## 实验性说明与安全提示

- **实验性模块**：`src/adapters/desktop-queue.ts` 为针对 Codex 桌面端本地会话队列的实验性适配，依赖宿主内部格式，随客户端版本变化可能失效；默认请以 CLI 会话为准。
- **私密模式边界**：桌面直连私密模式仅用于隐藏桌面主对话气泡中的正文，**不是磁盘加密**；`state/<agent>/relay/private/*.txt` 与 `archive.sqlite` 仍在本机以明文保存，展开工具调用详情仍可见。
- **严禁提交敏感数据**：`config.local.json`、`state/`、`worlds/`、`cache/`、`logs/` 已加入 `.gitignore`，提交或分享前请务必确认不包含 `accessToken`、真实 QQ 号、私聊内容与日记。

## License

[MIT](./LICENSE)
