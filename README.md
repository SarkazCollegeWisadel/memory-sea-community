# 记忆海 · Memory Sea Community

把一份本地笔记接给多个 AI 客户端。先读一小段带出处的原文，需要细节时再展开。客户端能建议新增或更正，只有本人逐笔批准才会写入。

[![Test](https://github.com/SarkazCollegeWisadel/memory-sea-community/actions/workflows/test.yml/badge.svg)](https://github.com/SarkazCollegeWisadel/memory-sea-community/actions/workflows/test.yml)　[接入与权限](docs/access.md)　[记忆与蒸馏](docs/methods.md)　[实测与复现](docs/status.md)　[MIT](LICENSE)

![记忆海的检索、最近收录与来源分布，画面使用虚构示例](docs/studio.webp)

## 第一次打开

需要 Node.js 24 或更新版本。仓库没有第三方 npm 运行依赖。示例是虚构记录。

```sh
git clone https://github.com/SarkazCollegeWisadel/memory-sea-community.git
cd memory-sea-community
node sea.mjs import examples/memories.json
node sea.mjs studio
```

打开 [本机工作台](http://127.0.0.1:8795/)，点右上角「示例模式」，选择终端提示的令牌文件。默认文件在 `.memory-sea/studio.token`。连接后搜索「学习台」，打开命中项即可阅读原文。`Ctrl K`、`⌘ K` 或 `/` 可聚焦搜索。

未连接时的示例页面使用八条演示数据，连接后只展示本地库。上面的导入命令会添加三条记录。导入只读取传入的 JSON，不会自动打开来源路径或扫描磁盘。

在编辑页按 Esc 可以返回原文，再按一次回到刚才的搜索结果。尚未提交的文字只存在本页内存中，断开、刷新或关闭标签页会清空草稿。

## 接入任意兼容的 Harness

在客户端的安全设置中单独配置 Bearer 令牌，然后给它这句指令。

> 用记忆海凭据以 Streamable HTTP 连接 `http://127.0.0.1:8790/mcp`。先用 `memory_context`，证据不足时用 `memory_get` 回查。修改只能提交 `memory_propose`，回执 `applied` 才算写入。

| 客户端能力 | 接法 |
| --- | --- |
| MCP over HTTP | 用上述地址和 `Authorization: Bearer <token>` 请求头 |
| 只支持 stdio | 在仓库目录使用 `node scripts/connect.mjs`，或配置脚本和令牌文件的绝对路径 |
| 普通 HTTP | 带相同请求头访问 `GET /v1` 发现工具，再向 `POST /v1/{工具名}` 发送 JSON |
| 只需要基础只读工具 | 单独启动 `node sea.mjs mcp` 或 `node sea.mjs mcp-http`，这两种模式只提供检索和上下文 |

`127.0.0.1` 指运行服务的电脑。跨设备使用已有的可信私网或具备身份验证的 HTTPS 通道，只转发客户端端口。请把 `8795` 留在本机。详见 [连接示例、Windows 隐藏启动与写入边界](docs/access.md)。

## 一次修改会经历什么

1. 你或客户端提交一条新记忆。更正时还需带上原记录的 `id` 和 `rev`。
2. 在「待我确认」核对原文、改动部分和一次性核对码。提案 10 分钟后过期。
3. Windows 在独立窗口再次展示内容，再调用 Windows Hello。其他系统需要在服务所在的交互终端核对并输入确认码。无法验证时保留原文。
4. 写入前再检查记录版本。更正会在同一事务中压缩保存旧版、更新关键词索引并清除旧向量。后续检索只返回当前版本。

<p>
  <img src="docs/mobile.webp" width="295" alt="手机宽度的记忆索引示例">
  <img src="docs/review.webp" width="295" alt="单条更正的原文比较与独立审批入口">
</p>

## 检索、压缩与模型

默认检索在本地执行。工作台与五个新工具使用 SQLite FTS5。可选的本机 Ollama `bge-m3` 支持命令行和基础只读 MCP 的混合检索。需要语义索引时先准备好本地模型，再运行 `node sea.mjs index`。

上下文按 UTF-8 字节控制长度，附带版本与原文位置。单条可按版本回查，整组可用 `replay` 里的参数重新检索并验证顺序和正文。可选的 OpenCode Go 蒸馏默认关闭。启用后，符合条件的普通长记录会以原句发送到外部模型，模型只能选句，不能覆盖记忆。请先看 [出站规则与研究依据](docs/methods.md)。

## 常用命令

### 整库快照

退出使用同一目录的工作台和服务，再为这次状态取一个名字。默认使用 `.memory-sea`，也可以通过 `MEMORY_SEA_HOME` 指定普通记忆库。以下命令在本机运行。

```sh
node sea.mjs snapshot save before-edit
node sea.mjs snapshot list
node sea.mjs snapshot verify all
node sea.mjs snapshot restore before-edit ./recovered-sea
```

第一次保存会压缩普通库的全部内容。之后每次保存只追加新数据块和版本索引。名称使用小写字母、数字、下划线或连字符，不能使用 `all`。已有名称不会被其他内容覆盖。有未合并的 SQLite 日志时会拒绝保存，请正常退出写入程序，保留日志文件。

每个快照都能直接还原到新目录，包括屏蔽状态、索引、学习事件和单条更正历史。校验会逐份解压到临时文件，核对 SHA-256 和 SQLite 完整性，需留出一份库的空间。恢复后将 `MEMORY_SEA_HOME` 指向新目录即可检查。恢复不会替换当前库，也不会复制访问凭据或独立加密归档。

快照按需保存，日常更正继续自动保留单条旧版。归档 `history.db` 采用 64 KiB 分块、按 SHA-256 去重和 Zstandard 无损压缩，包含历史原文。请像保护原库一样保护它，并在所有写入停止后另存独立备份。旧版本共享数据块，磁盘损坏可能同时影响多个版本。

### 查询与更正

```sh
node sea.mjs search "学习台" --keyword
node sea.mjs inject "学习台"
node sea.mjs retain desk
node sea.mjs correct desk "学习台的搭建笔记保存在手册第 12 页。"
node sea.mjs edition desk 1
node sea.mjs learn desk review-01
node sea.mjs suppress walk
npm test
node scripts/benchmark.mjs
```

这些本机 CLI 命令由有文件权限的操作者直接执行。`suppress` 会屏蔽记录，已屏蔽 ID 不能通过重导入恢复。普通笔记与历史版本存放在本机明文数据库。私密文件应放入[独立加密归档](docs/access.md#独立归档)，不要导入普通库。**持有共享令牌就能读取普通库**。需要隔离不同信任范围时，请使用独立目录、实例和凭据。

[架构取舍](docs/why-this-architecture.md) · [界面素材](docs/visual.md) · [自动化验收](.github/workflows/test.yml)
