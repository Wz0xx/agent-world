---
name: agy-world
description: 管理 AGY 的独立 QQ 入口（agy-world）：检查配置与运行环境、启动或重启 OneBot v11 桥接、查看持久化家会话状态与 QQ 快捷指令说明。当用户提到 agy-world、QQ 桥、启动 AGY QQ、检查 QQ 配置时使用。
---

# agy-world（AGY QQ 世界入口）

`agy-world` 是 `agent-world` 中专属于 **AGY** 的独立 QQ 入口，使用独立 OneBot v11 WebSocket 通道接入（兼容 SnowLuma / NapCat / Lagrange 等），并将对话续入持久化家会话。

## 核心路径与文件

- **侧边栏面板**：可在左侧栏或右侧辅助栏 `+` 菜单直接打开 **🐱 AGY World** 与 **⚡ Codex World**（也可通过工具 `open_agy_world` / `open_codex_world` 打开）。
- **项目目录**：`<agent-world-dir>`（可通过环境变量 `AGENT_WORLD_ROOT` 指定）
- **独立启动脚本**：`<agent-world-dir>\agy-world.ps1`
- **配置文件**：`config.local.json`（模板：`config.example.json`）
- **会话状态**：`state\agy\session.json`（保存 `sessionId`、`cwd`、`mode`、`model`、`updatedAt`）

## 常用操作

### 1. 检查环境与配置状态

```powershell
Set-Location '<agent-world-dir>'
.\agy-world.ps1 -Check
```

确认输出中 `agy.exe` 路径与版本正常，以及 `ownerQQ`、`agents.agy.wsUrl`（或 `snowlumaConfigPath`）是否已填妥。

### 2. 启动 `agy-world` 桥接

从对话中帮用户启动长驻桥接时，使用后台/守护任务模式运行：

```powershell
Set-Location '<agent-world-dir>'
.\agy-world.ps1
```

### 3. 配置说明（`config.local.json`）

- `ownerQQ`：主人 QQ 号（必填，仅主人私聊放行，非主人与群聊默认静默拦截）。
- `agents.agy.wsUrl` & `agents.agy.accessToken`：OneBot v11 网关分配给 AGY 的独立 WebSocket 端口与 token（也可留空两者，改为填写 `snowlumaConfigPath` 指向对应的 OneBot JSON 配置文件）。
- `agents.agy.defaultCwd`：默认工作目录。
- `agents.agy.mode`：默认执行模式（`auto`、`accept-edits`、`plan`）。

> **安全提醒**：绝不读取、打印或泄露 `accessToken`。

## QQ 快捷指令（仅主人私聊生效）

- `/help`：查看指令列表
- `/status`：查看当前绑定的 `sessionId`、工作目录、模式、模型与排队状态
- `/new [首句]`：开启新的持久化家会话
- `/resume <id>`：绑定到指定的历史会话 ID
- `/stop [clear]`：中断当前任务（加 `clear` 同时清空排队）
- `/cd <目录>`：切换当前工作目录
- `/mode <auto|accept-edits|plan>`：切换执行模式
- `/model <模型名>`：切换模型
