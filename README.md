# Memory Sea Community · 记忆海社区版

本地优先、零外部依赖的个人记忆索引层。

普通生活事实与工作成果摘要保存在本地 SQLite，工作正文保留在原文件中、只存出处指针；通过 **单进程原生 Streamable HTTP MCP 桥** 与 **stdio MCP**，让本机及私有局域网内的多个 AI 客户端（Antigravity、Gemini、Codex、Claude、Cursor、Muse、DSH 及任意兼容 MCP 的宿主）共用同一份只读记忆库。

- **零第三方依赖**：纯 Node.js 24（内置 `node:sqlite` + FTS5），无需 `npm install`，无需 Python / `uvx` / `mcp-proxy`。
- **无感后台运行**：单进程常驻，Windows 支持无黑窗静默拉起；不做高频全盘扫描，仅在需要向量检索或补索引时按需调用本机 Ollama（`bge-m3`），离线自动回退关键词检索。
- **多端统一只读接入**：一个 `127.0.0.1:8790/mcp` 端点 + Bearer Token，同时服务多个 Agent 宿主，原生支持 `memory_search` 与 `memory_context`。
- **隐私硬隔离**：普通记忆支持显式更正与永久屏蔽；私人或临床等敏感文件单独进入 AES-256-GCM 加密归档（Windows 默认 DPAPI 护钥），绝不进入检索、向量化或 MCP。

---

## 为什么选择这个方案

如果你用过把 `uvx + mcp-proxy + Python` 串在 stdio 外面的桥接方案，或者部署过带独立向量库、图数据库与后台同步守护进程的记忆系统，通常会遇到三个痛点：**依赖链脆弱且反复弹黑窗、后台常驻吃 CPU/内存影响日常用电脑、以及多 Agent 之间各管各的记忆**。

Memory Sea Community 选择一条更克制的路线：**只保留「只读检索 + 混合召回 + 单进程 MCP 桥 + 按需向量」的最小闭环**。

| 对比维度 | Memory Sea Community（本方案） | `uvx` + `mcp-proxy` + stdio 代理链 | 重型记忆平台 / 独立向量库 / 云端 RAG |
|---|---|---|---|
| **运行时进程与依赖** | **1 个原生 Node 进程**，0 npm 依赖，0 Python 依赖 | 5~6 个嵌套进程（`uvx`/`uv`/`python`/`mcp-proxy`/子进程） | 独立数据库 + 向量服务 + Worker + 后台同步器 |
| **桌面日常体感** | 无黑窗、静默常驻，日常几乎零 CPU 占用；仅向量刷新时按需唤醒 Ollama | 容易因环境重装/子进程拉起闪黑窗，常驻多套运行时 | 常驻内存与后台扫描开销高，易拖慢日常办公 |
| **冷启动与稳定性** | 秒级启动，进程内直接查 SQLite，无二次 JSON-RPC 转发或孤儿进程 | 依赖拉取易超时，父进程退出易留僵尸或断连 | 升级与迁移链路重，排障成本高 |
| **多端共享读取** | 原生 Streamable HTTP `/mcp`，多个宿主直连同一端口与 Bearer Token | 每个宿主各自拉起子进程，难以跨端共享或跨机访问 | 往往需要自建网关或托管账号 |
| **隐私与数据归属** | 100% 本地磁盘；摘要+出处不搬运原文；敏感资料独立加密永不上 MCP | 取决于底层服务实现 | 云端方案存在数据出境与平台锁定 |
| **离线可用性** | 内置 SQLite FTS5，无网或无 Ollama 时仍可秒级关键词检索 | 依赖外网缓存或本地代理环境 | 多数云端或重依赖方案离线即瘫痪 |

> 更完整的工程对比、安全边界与适用场景说明，见 [为什么选择这套极简无感架构](docs/why-this-architecture.md)。

---

## 使用说明

### 1. 三分钟快速上手（CLI）

前置要求：**Node.js 24+**（内置 SQLite FTS5，无需安装任何 npm 包）。示例数据均为虚构。

```sh
git clone https://github.com/SarkazCollegeWisadel/memory-sea-community.git
cd memory-sea-community

node sea.mjs import examples/memories.json
node sea.mjs search "学习台" --keyword
node sea.mjs inject "学习台"
npm test
```

预期导入 3 条记录，关键词搜索命中 `desk`，出处指向 `examples/study-desk.md`。

> 建议把环境变量 `MEMORY_SEA_HOME` 设为仅自己可访问的固定绝对路径（例如 `D:\memory-sea-data` 或 `~/.local/share/memory-sea`），避免在不同工作目录启动时打开另一份库。

### 2. 开启本地混合检索（关键词 + BGE-M3 向量）

中文或中英混合场景推荐本机 Ollama + `bge-m3`。首次拉取模型需要联网，推理与索引完全在本机 `127.0.0.1:11434` 完成，项目不分发模型权重：

```sh
ollama pull bge-m3
node sea.mjs index
node sea.mjs search "考试前的复习安排"
```

- 返回 `mode: "hybrid"` 且 `vectorStatus: "available"` 表示关键词（FTS5 BM25）与语义向量（1024 维余弦）已通过 RRF 融合召回。
- 未建索引时返回 `unindexed`，Ollama 不可用时自动降级为 `unavailable` 并保留关键词命中；加 `--keyword` 可强制纯离线检索。
- 已安装的 Ollama 会由内置无窗管理器按需拉起，不会抢占前台或弹出控制台窗口。算法公式与阈值见 [分层记忆、检索和模型选择](docs/methods.md)。

### 3. 启动单进程 Streamable HTTP MCP 桥（多端共享只读）

让本机所有支持 Streamable HTTP MCP 的 AI 客户端共用同一套只读记忆服务，只需启动一个进程：

```sh
# 建议先生成一个随机 Token（至少 16 位；本地回环或私有 Tailnet 下最低允许 8 位）
# Linux / macOS
export MEMORY_SEA_HOME="$HOME/.local/share/memory-sea"
export MEMORY_SEA_MCP_TOKEN="replace-with-your-random-token"
node sea.mjs mcp-http
```

```powershell
# Windows PowerShell（前台调试）
$env:MEMORY_SEA_HOME = "D:\memory-sea-data"
$env:MEMORY_SEA_MCP_TOKEN = "replace-with-your-random-token"
node sea.mjs mcp-http
```

启动后默认仅监听 `http://127.0.0.1:8790`：

- `GET /health`：本地健康检查，不返回任何记忆正文。
- `POST /mcp`：标准 Streamable HTTP JSON-RPC 2.0 端点，必须携带 `Authorization: Bearer <YOUR_TOKEN>`，暴露 `memory_search` 与 `memory_context` 两个只读工具。

#### 环境变量说明

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MEMORY_SEA_HOME` | `.memory-sea` | 记忆库目录，建议始终指定绝对路径 |
| `MEMORY_SEA_MCP_HOST` | `127.0.0.1` | 监听地址，默认仅允许本机回环 |
| `MEMORY_SEA_MCP_PORT` | `8790` | 监听端口 |
| `MEMORY_SEA_MCP_TOKEN` | 无（必填之一） | Bearer 鉴权凭据（与 `MEMORY_SEA_MCP_TOKEN_FILE` 二选一，未配置则拒绝启动） |
| `MEMORY_SEA_MCP_TOKEN_FILE` | 无（必填之一） | 仅含 Token 字符串的本地文件路径（推荐用于后台脚本，避免凭据留在命令行） |
| `MEMORY_SEA_MCP_ALLOWED_HOSTS` | 空 | 额外放行的 `Host` 请求头，逗号分隔（如 `100.64.0.10,your-host.tailnet.ts.net`）；`127.0.0.1` 与 `localhost` 默认放行 |

#### Windows 无黑窗后台常驻

仓库提供零弹窗启动脚本 `scripts/start-mcp-http.ps1`，内部通过 `Win32_Process.Create`（`ShowWindow = 0`）拉起单进程 `node.exe`，终端关闭后服务继续稳定运行，日常不弹黑窗：

```powershell
# 1. 把 Token 写入仅当前用户可读的文件
Set-Content -Path "$env:USERPROFILE\.memory-sea-mcp.token" -Value "replace-with-your-random-token" -NoNewline

# 2. 无黑窗启动（或复用已健康运行的实例）
.\scripts\start-mcp-http.ps1 `
  -DataHome "D:\memory-sea-data" `
  -TokenFile "$env:USERPROFILE\.memory-sea-mcp.token"

# 3. 仅做健康检查（不重启）
.\scripts\start-mcp-http.ps1 -CheckOnly

# 4. 修改配置或 Token 后强制平滑重启
.\scripts\start-mcp-http.ps1 `
  -DataHome "D:\memory-sea-data" `
  -TokenFile "$env:USERPROFILE\.memory-sea-mcp.token" `
  -ForceRestart
```

### 4. 多客户端接入配置示例

#### 通用 Streamable HTTP MCP 客户端（Antigravity / Gemini / Muse / Cursor / 任意 HTTP MCP 宿主）

```json
{
  "mcpServers": {
    "memory_sea": {
      "serverUrl": "http://127.0.0.1:8790/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_TOKEN>"
      }
    }
  }
}
```

#### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.memory_sea]
url = "http://127.0.0.1:8790/mcp"
http_headers = { Authorization = "Bearer <YOUR_MCP_TOKEN>" }
```

#### 本地 stdio MCP（单宿主零端口模式）

如果只给单个本地客户端使用，无需开启 HTTP 端口：

```json
{
  "mcpServers": {
    "memory_sea": {
      "command": "node",
      "args": ["/abs/path/to/memory-sea-community/sea.mjs", "mcp"],
      "env": {
        "MEMORY_SEA_HOME": "/abs/path/to/memory-sea-data"
      }
    }
  }
}
```

#### 可选：通过 Tailscale Serve 仅向私有 Tailnet 共享（严禁公网 Funnel）

若需要手机、平板或另一台个人设备上的 Agent 读取本机记忆海，保持 `mcp-http` 仅绑定 `127.0.0.1:8790`，用 Tailscale Serve 转发到私有 Tailnet 端口，并将你的 Tailnet IP / MagicDNS 加入 `MEMORY_SEA_MCP_ALLOWED_HOSTS`：

```sh
# 仅在你的私有 Tailnet 内可访问，切勿启用 tailscale funnel
tailscale serve --bg --tcp 8791 tcp://127.0.0.1:8790
```

> **安全边界**：切勿将 `MEMORY_SEA_MCP_HOST` 设为 `0.0.0.0` 或暴露到公网 / Tailscale Funnel；若跨设备访问，请使用至少 32 位高熵随机 Token，并配合 [Quad Agent Bridge](https://github.com/SarkazCollegeWisadel/quad-agent-bridge) 统一转发给多端 Agent。

### 5. 管理普通记忆与独立加密归档

```sh
# 更正、显式学习强化、提升长期、永久屏蔽
node sea.mjs correct exam "几何考试改到了周五"
node sea.mjs learn exam review-1
node sea.mjs retain exam
node sea.mjs suppress exam

# 私人 / 临床敏感文件：独立 AES-256-GCM 加密归档（永不进入普通检索与 MCP）
node sea.mjs archive add document-1 clinical ./synthetic-note.txt
node sea.mjs archive restore document-1 REVISION ./restored-note.txt
```

- 更正保留原 ID 与出处，旧向量立即失效；屏蔽同时作用于搜索与上下文，且重新导入相同 ID 不会复活。
- 加密归档在 Windows 默认由当前用户 DPAPI 保护密钥；Linux / macOS 将 `MEMORY_SEA_KEY_FILE` 指向自己单独备份的 32 字节随机密钥文件。

---

## 文档导航

- [为什么选择这套极简无感架构](docs/why-this-architecture.md)
- [分层记忆、检索和模型选择](docs/methods.md)
- [已验证范围与待办清单](docs/status.md)
- [MIT 许可证](LICENSE)
