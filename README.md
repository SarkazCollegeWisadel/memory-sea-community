# Memory Sea Community · 记忆海社区版

本地个人记忆工具。生活事实进入记忆库；工作记录只存成果摘要和出处。搜到“学习台”后可以沿出处打开本地笔记，具体制作过程由你决定何时阅读。社区预览版提供命令行和只读 MCP 接口，默认数据目录是当前目录的 `.memory-sea/`。示例均为虚构。

## 第一次运行

需要 Node.js 24 或更高版本（含 SQLite FTS5）。无需 npm 安装依赖。先在克隆目录执行：

```sh
git clone https://github.com/SarkazCollegeWisadel/memory-sea-community.git
cd memory-sea-community
node sea.mjs import examples/memories.json
node sea.mjs search "学习台" --keyword
node sea.mjs inject "学习台"
npm test
```

预期导入 3 条，关键词搜索命中 `desk`，出处是 `examples/study-desk.md`。普通库使用明文 SQLite；建议把 `MEMORY_SEA_HOME` 设为仅自己可访问的固定绝对路径，避免从另一个目录启动时打开另一份库。示例中的“明天”用于演示，程序不会据此创建提醒。

### 开启混合检索

中文或中英混用，首选 **BGE-M3**。安装 Ollama 后执行下列命令。首次下载需要联网，计算使用本机 11434 端口。项目不分发权重。

```sh
ollama pull bge-m3
node sea.mjs index
node sea.mjs search "考试前的复习安排"
```

返回 `mode: hybrid` 和 `vectorStatus: available` 表示已走关键词和向量两路。没有建索引时为 `unindexed`；模型不可用时为 `unavailable`，关键词仍可用。显式 `--keyword` 可全程离线。修改摘要后重跑 `index`，只补缺失或失效的向量。已安装的 Ollama 可以由向量请求按需启动。[模型选择与分层公式](docs/methods.md)

### 管理普通记忆

```sh
node sea.mjs correct exam "几何考试改到了周五"
node sea.mjs search "周五" --keyword
node sea.mjs learn exam review-1
node sea.mjs retain exam
node sea.mjs suppress exam
node sea.mjs search "周五" --keyword
```

更正保留 ID 和出处，旧向量立即失效。屏蔽对搜索和上下文同时生效；重新导入相同 ID 不会让它重新出现。屏蔽记录仍留在磁盘上。每次 CLI 调用都会重新打开数据库，可直接重复最后一步检查重启后的结果。

### 受保护的资料

在 Windows 上，显式选择的文件可以写入独立的加密归档：

```sh
node sea.mjs archive add document-1 clinical ./synthetic-note.txt
node sea.mjs archive restore document-1 REVISION ./restored-note.txt
```

先准备自己的合成测试文件；将 `REVISION` 换成归档命令返回值。分类可选 `private` 或 `clinical`。每次提交不同内容会保留一个修订，恢复只写入新文件。归档使用 AES-256-GCM，默认由 Windows 当前用户 DPAPI 保护密钥。其他平台需把 `MEMORY_SEA_KEY_FILE` 指向自己保管的 **32 个随机字节**文件，并单独备份。归档 ID 和修订摘要属于元数据，请用无个人含义的 ID。普通导入只接受 `life`、`work`，不会识别误填在普通摘要里的敏感正文。加密归档不参与检索、向量化或 MCP；本版尚无自动备份轮换和跨机器恢复验收。

### Agent 接入

在支持 stdio MCP 的宿主中设置命令 `node`，参数为 `sea.mjs` 的绝对路径和 `mcp`，并在宿主配置中显式设置 `MEMORY_SEA_HOME` 为同一个库。两个只读工具是 `memory_search` 和 `memory_context`。一次上下文最多三条、360 个 UTF-16 码元，包含摘要与出处。请将这个 MCP 连接专用于获准读取整个普通库的宿主。公开版尚未移植私有部署的分会话授权、桌面管理面板及自动注入回执。

[算法与模型](docs/methods.md) · [已验证与未完成](docs/status.md) · [MIT 许可证](LICENSE)
