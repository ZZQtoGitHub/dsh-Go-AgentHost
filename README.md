# dsh-Go-AgentHost

独立的 DSH Go 外部 Agent Host：在没有启动 DSH 主程序的机器上，统一发现、启动和管理 Claude Code、Codex 以及其他 ACP Agent 会话，并通过 HTTP/WebSocket、局域网网关或中继连接客户端。

> 项目主体位于 [`runtime/agent-host`](runtime/agent-host)。它是一个纯 Node.js ESM 包，不依赖 Go 编译器，也没有 npm 运行时依赖。

另有独立的 [DSH Web 删除适配器 0.0.3](runtime/dsh-go-delete/README.md)，供 dsh-go 通过 SSH 启动 Linux DSH Web 时使用。它保留交接保护并恢复 Web 默认的插件热重载，不随 Agent Host 安装或启动。

## 能力概览

- **会话托管**：Agent 进程与客户端连接解耦；客户端断开只取消订阅，会话继续运行，重新连接后可恢复同一会话。
- **多后端发现**：发现本机可用 Agent CLI，读取历史会话，并通过共享 WebSocket channel 发送输入、接收事件和安装进度。
- **DSH 通道**：若本机存在 DSH Go 发布的 `ask.json`，新建 Agent 会话可获得 `dsh` stdio MCP 服务和 `ask_dsh` 工具。
- **远程连接**：支持设备配对、Noise 握手、局域网连接、可选 WebRTC/P2P，以及配置中继服务。
- **后台服务**：支持前台运行、后台启动/停止、安装版本切换和开机自启。
- **个人版 ABC**：沿用原版 DSH Go 的会话启动、模型选择和重连操作，默认进行通道预检、显示自选用途推荐并复核历史唤醒。无需重建客户端或增加 Web 服务。见[实现边界](docs/personalized-agent-host-architecture.md)。
- **安全默认值**：HTTP 默认仅监听 `127.0.0.1`；请求必须携带 Bearer token 或 HttpOnly cookie；诊断日志会清理已知密钥格式。

## 系统要求

- Node.js **22 或更高版本**。
- 需要使用哪种 Agent，就必须另外安装并登录对应 CLI（例如 Claude Code 或 Codex）。Agent Host 不会替代这些 CLI 的登录流程。
- Linux、macOS 和 Windows 的服务/自启行为由运行平台决定；远程网关还需要操作系统允许相应网络访问。

## 安装与启动

**要用本仓库的 ABC，请运行本仓库代码。** 公共 npm 包和手机内置包不一定包含这些改动。以下是公共包的安装方式：

```sh
npm install --global dsh-go-agent-host
dsh-go-agents --version
dsh-go-agents serve
```

从本仓库开发运行：

```sh
cd runtime/agent-host
node bin/dsh-go-agents.js --version
node bin/dsh-go-agents.js serve
```

`serve` 默认监听 `127.0.0.1`，端口 `0` 表示由系统分配，数据目录默认为 `~/.dsh-go/agents`。启动后会在 stdout 输出连接地址：

```text
http://127.0.0.1:<port>/?token=<token>
```

该 URL 等同登录凭据，不要提交到仓库、聊天记录或共享日志中。首次启动会生成令牌；如果数据目录中留有上次异常退出的实例记录，Host 会在接管时复用该令牌。也可以显式指定监听地址、端口和数据目录：

```sh
dsh-go-agents serve --host 127.0.0.1 --port 47120 --data ~/.dsh-go/my-agents
```

按 `Ctrl-C` 或发送 `SIGTERM`，Host 会关闭 WebSocket、停止它管理的 Agent，并释放占用的端口。

## 后台运行与生命周期

```sh
dsh-go-agents start                         # 后台启动；已运行时复用现有 Host
dsh-go-agents status                        # 查看状态；未运行时退出码为 1
dsh-go-agents stop                          # 停止 Host 及其管理的 Agent
dsh-go-agents autostart on                  # 设置随系统/用户登录启动
dsh-go-agents autostart off
dsh-go-agents update                         # 发布当前包版本并安排空闲重启
dsh-go-agents uninstall                      # 移除已安装的 Host 程序，保留会话数据
```

`start` 首次运行时会把当前包发布到 Host 程序目录，后续启动沿用已发布版本；可用
`start --json` 输出机器可读的实例信息。普通输出和 JSON 输出都包含认证信息，必须按凭据处理。`update` 是发布当前本地包并安排受管实例在空闲时切换，
不是联网检查或下载新版本，可用 `update --id <id>` 指定版本标识。`autostart` 使用默认程序目录，
不接受 `--data`；`uninstall` 会移除程序和自启动配置，但保留 `--data` 指定的会话数据。

**已有后台 Host 时**，仅修改源码、提交或执行 `start` 不会替换已安装版本。先确认工作已保存，核对所用程序目录和数据目录。决定切换时，在本仓库 `runtime/agent-host` 执行 `node bin/dsh-go-agents.js update`，再按需 `node bin/dsh-go-agents.js start`。若要回退，可在先前已验证的源码版本执行同样的更新。通常只需替换 Agent Host，不用重启独立运行的 DSH；不要随意执行 `stop`，它还会尝试停止由该 Host 托管的 DSH。

**SSH 自动更新**：官方客户端比较包内容哈希和版本号。如果手机内置版本更新且哈希不同，运行时开启自动更新可能安排切回官方包；即使关闭自动更新，在服务未运行时客户端也可能安装较新的内置包再启动。客户端也可能直接走原 DSH 桥而没有连接此 Host。升级后请核对实际使用的 Host，不能只看 CLI 版本号。不要伪造高版本号阻止更新。

`serve` 和 `start` 都接受 `--host`、`--port` 和 `--data`。常用选项：

- `--json`：`pair`、`join`、`relay`、`devices`、`remote` 输出机器可读 JSON。
- `--id <id>`：安装/更新时使用的版本标识，默认是当前包版本。
- `--version`：只打印版本号。

同一个数据目录只允许一个 Host；重复启动会返回 `already-running`（CLI 退出码 3）。运行时会创建权限为 `0600` 的 `host.json`，其中包含地址、令牌和 PID；正常退出会删除它，异常退出后下次启动会安全接管。Host 程序版本默认安装在 `~/.dsh-go/host`，也可用 `DSH_GO_HOST_HOME` 调整；它与 `--data` 指定的会话数据目录相互独立，并保留当前版本和必要的上一版本以支持更新切换流程。

## 设备配对与远程网关

网关在需要配对或已有已配对设备时启动监听；未使用远程网关时不会主动开放外部连接。配对设备使用 Noise IK 握手认证，之后可通过网关访问 Agent Host、当前机器的 DSH 和 Hive 数据流。网关默认监听所有网卡；需要限制到指定地址时设置 `DSH_GO_GATEWAY_HOST`（例如 `127.0.0.1`）。

```sh
dsh-go-agents pair                                   # 创建 5 分钟有效的配对链接
dsh-go-agents join '<pairing-link>'                  # 在另一台机器加入
dsh-go-agents devices                                # 列出已配对设备
dsh-go-agents relay status                           # 查看中继状态
dsh-go-agents relay set https://relay.example --token '<token>'
dsh-go-agents relay on
dsh-go-agents relay off
```

`pair` 也可以直接配置中继：

```sh
dsh-go-agents pair --relay https://relay.example --relay-token '<token>'
```

中继令牌只通过命令行参数传给当前进程，不应出现在脚本或共享 shell 历史中；更安全的做法是使用受控的本机凭据注入。网关发现使用 UDP 端口 **47115**；实际 TCP/中继端口以配对状态为准。若只需要本机访问，可不执行 `pair`，保持默认回环监听。

## 远程账户与主机连接

远程账户命令用于登录 DSH Go 的远程服务并连接同一账户下的其他 Host：

```sh
dsh-go-agents remote status
dsh-go-agents remote login --server https://server.example --provider <provider-id>
dsh-go-agents remote login --server https://server.example --email <email> --password <password>
dsh-go-agents remote pair --server https://server.example
dsh-go-agents remote confirm <code>
dsh-go-agents remote hosts
dsh-go-agents remote connect <host-id>
dsh-go-agents remote disconnect [<host-id>]
dsh-go-agents remote logout
```

密码登录需要同时提供 `--email` 和 `--password`；OAuth 登录会输出登录 URL 和过期时间。避免把密码直接写进 shell 脚本或 CI 日志。

## HTTP / WebSocket 接口

所有接口都需要以下任一种认证方式：

```http
Authorization: Bearer <token>
```

或先访问带 token 的启动 URL，让 Host 设置 `HttpOnly; SameSite=Strict` cookie `dsh-go-agents-auth`。启动 URL 本身只用于引导登录，后续请求不要再把 token 放入 URL。

主要接口：

| 路径 | 方法 | 用途 |
| --- | --- | --- |
| `/` | `GET` / `HEAD` | 返回 Host 名称和版本 |
| `/dsh-go/v1/agent-host` | `GET` / `POST` | Host 状态（`?ping=1` 为轻量探活）、停止/重启、自启动设置 |
| `/dsh-go/v1/agent-backends` | `GET` | 后端发现；支持 `lang`、`refresh`、`only`、`mode`、`wsl` 查询参数 |
| `/dsh-go/v1/agent-backends/sessions` | `GET` | 查询某后端保存的会话，可传 `backend`、`cwd` |
| `/dsh-go/v1/agent-backends/image` | `GET` / `HEAD` | 读取 Agent 事件引用的图片 |
| `/dsh-go/v1/agent-backends/channel` | WebSocket | 创建/附加会话，传入输入并接收事件 |
| `/dsh-go/v1/gateway` | `GET` / `POST` | 配对、设备和中继状态 |
| `/dsh-go/v1/remote-account` | `GET` / `POST` | 远程账户登录和主机连接 |
| `/dsh-go/v1/dsh` | `GET` / `POST` | 查询或管理本机 DSH |

WebSocket 首个业务帧为 `{ "op": "ready", "v": 1 }`，单条消息上限为 4 MiB。客户端请求带 `id`，响应为 `{id, ok, result|error}`；Host 会推送 `events`、`closed` 和 `install-progress` 等事件。具体 channel 操作以 DSH Go 外部 Agent 协议为准，输入不会因为重连而自动重发。

## 在官方 DSH Go 里使用 ABC

本仓库的 `serve`（含本版本后台运行器启动的 `serve`）默认开启以下行为。手机仍发原有 v1 请求，共享命令表保持 68 项。无需另开服务，也不用给现有客户端发送新命令。

1. **A · 启动前检查**：按原来的方式选择模型通道、新建或唤醒会话。明确绑定单个共享通道时，Host 在启动前检查绑定、可用凭据、模型槽和协议是否适配，配置异常通过原有错误提示反馈。先在「模型通道」修复，再手动重试。不会因为预检不通过而另选模型或通道。未绑定、独立原生配置及 Pi 多提供方沿用自身选择。预检不查询远端余额、连通性或可用额度，也不替代登录。
2. **B · 用途推荐**：在当前共享通道的「备注」填入一行，例如 `@用途 代码=模型甲;审查=模型乙;长文`，把示例模型名换成实际模型 ID。重新打开模型选择面板查看说明。未写 `=模型ID` 的标签对应通道默认模型槽或列表首项。只有当前通道声明、当前会话也提供的选项才会标注；保留原说明、顺序和当前选择，点选才切换。不分析对话、不调用模型、不显示自由文本备注。
3. **C · 断线续接**：仍从原会话或历史列表进入。在线直接附加到同一实例，单独 `attach` 遇到离线只返回 `not-live`；只有客户端发出 `open` 的 `resume` 请求才会唤醒。Claude、Codex 和 DSH ACP 对有记录的会话核对工作目录、原通道来源、标识和传输方式。原生目录信息有冲突、通道变化或没有空闲槽时先停止；请核对原目录/通道，或另建会话。不会自动重发输入。**重新打开历史并不恢复已经退出的进程或未落盘的任务。**

用途词可用 `代码 / 审查 / 推理 / 写作 / 看图 / 长文 / 快速 / 调研` 或对应 `coding / review / reasoning / writing / vision / long-context / fast / research`。英文写法如 `@use coding=one;review=two`。同一用途先取备注中能匹配的首项，再参考已保存的[个人路由](#个人路由实验能力)标签；普通备注不参与。它们是你标注的偏好，不是性能评测。没有配置时模型列表保持原样。

最近匹配记录单独存放在 `recent-work.json`，最多 256 组后端与会话、目录、通道的匹配摘要，不含明文标识、路径、标题、正文或凭据。摘要用于比较，不是加密。旧会话或超出记录上限的会话没有先前通道可比，会核对这次实际返回的会话标识和传入目录。Claude/Codex 查原生历史，DSH ACP 有匹配目录时直接核对原引用及启动结果，没传目录时要能查到历史。相同通道 ID 下的端点、模型、原生账号等内部改动无法全部检出。索引损坏时不覆盖旧文件，先排查再恢复；不会妨碍在线附加。其他 ACP 使用原后端的历史能力。

### 高级接口与关闭方式

日常使用不需要下列参数。前台启动时可关闭个性化行为，或用独立目录测试扩展接口（以下两条二选一）：

```sh
node bin/dsh-go-agents.js serve --personal off
node bin/dsh-go-agents.js serve --data /path/to/isolated-test-data --personal ABC
```

`--personal` 只用于 `serve`，不会写进后台设置。除 `off` 外，只接受不重复的大写 A、B、C，必须显式指定 `--data` 并监听回环。字母方式只开启选中的客户端行为，**同时**分别增加 4、2、5 项扩展操作，全开共 79 项。扩展对整个 Host 上的授权调用者有效，包含已有远程通道，回环监听并非按用户隔离。别把测试目录或启动输出提交到 Git。

直接调用库时，默认不开启客户端增强或扩展。`startAgentHost({dataRoot, hub: {appFeatures: 'ABC'}})` 与个人版常规启动等效。下列 `personalRoutes`、`routePlanning`、`workRecovery` 独立控制扩展接口，不要求原版客户端支持它们。未启用的操作返回 `unknown-op`。

### 个人路由（实验能力）

**如何启用测试**：从本仓库调用 `startAgentHost({ dataRoot, hub: { personalRoutes: true } })`，使用独立测试目录和默认回环监听。只有布尔值 `true` 启用；默认 CLI 没有开启它，客户端也不能通过消息自行开启。无需启动常驻服务即可验证：在 `runtime/agent-host` 下执行 `node --test tests/route-websocket.test.mjs`，用例会建立临时 Host 和两条真实 WebSocket 连接，后端使用本地替身。

**开关作用于整个 Host，不按客户端隔离**。WebSocket 和已有授权的远程 `agentBackends/call` 共用命令表；若该 Host 已允许远程访问，开启后这些客户端也能读写同一组路由。实验本身不开通远程访问。`open` 不接受路由记录作为切换通道的指令；B 只在模型说明中参考匹配的用途标签。

| 操作 | 请求字段与结果 |
| --- | --- |
| `routes` | 返回逐条预检的数组。可传 `routeId` 只查一条；已删除时为 `[]`。失败项保留 `route` 及 `updatedAt`，另有 `ok: false, reason`。 |
| `route-save` | 必填 `routeId`、`channelId`、`model`；可选 `backendIds`、`capabilities`、`policy`。返回完整记录。新建不带 `expectedUpdatedAt` 或传 `null`；替换须传上次读取的数字版本。**整条替换**，要保留的可选字段须一并传回。 |
| `route-resolve` | 必填 `routeId`。成功返回 `route`、通道元数据及符合通道协议的注册后端；失败返回错误，不切换到其他模型。 |
| `route-remove` | 必填 `routeId` 和数字 `expectedUpdatedAt`。成功返回 `{ "removed": true }`，不删除共享通道。 |

请求的 `id` 只关联响应，不能当 `routeId`。以下为示例帧，假设第一次保存返回 `updatedAt: 101`，再次保存返回 `updatedAt: 102`。实际请求必须使用 Host 返回的数值，不能用本机时间、记录格式 `version` 或自行加一代替。

```jsonl
{"id":1,"op":"route-save","routeId":"review","channelId":"one","model":"M","backendIds":["codex"],"expectedUpdatedAt":null}
{"id":2,"op":"routes","routeId":"review"}
{"id":3,"op":"route-save","routeId":"review","channelId":"one","model":"N","backendIds":["codex"],"expectedUpdatedAt":101}
{"id":4,"op":"route-remove","routeId":"review","expectedUpdatedAt":102}
```

**冲突处理**：当前记录与预期不符（包括同名重建、无条件覆盖、已被删除）返回 `route-conflict`，不改磁盘；删除缺版本或版本类型错误返回 `bad-request`。保留本地草稿，通过 `routes` 定向重读，对比差异，等用户重新确认。记录已删除时，不能自动把旧编辑改为新建。若连接中断、写入结果不明，先重读，不能盲目重试。全表超过帧上限时返回 `routes-too-large`，也可按已知 `routeId` 重读。

**能力边界**：路由只保存非敏感元数据，通道负责凭据。不要在名称、标签或策略里填写敏感信息。预检区分 `unknown-route`（仅解析）、`unknown-channel`、`missing-key`、`model-unavailable`、`gateway-unavailable`、`backend-unavailable` 与 `channel-inspection-failed`。检查注册及本地配置，不探测 CLI、远端额度或可达性。保存、预检和删除均不启动 Agent、改变全局绑定或影响运行中的会话；策略只作记录，不执行自动回退。

**后端适配**：`route.backendIds` 是你保存的清单，结果顶层的 `backendIds` 才是本次通过检查的候选。指定清单时保留你的顺序，绝不添加清单外的后端；留空表示不限制后端，按注册顺序列出匹配项。列出候选不等于选择或绑定。比如，只有 Anthropic 接口的直连通道不能给 Codex 直连；如果只指定 Codex，未注册会返回 `backend-unavailable`，已注册但协议不适配则返回 `channel-unfit`。若同时指定 Claude 且它也已注册，只列出 Claude。

网关通道按网关的协议转换能力检查，网关未运行不改走直连。独立 DSH 还会核对直连协议与认证头类型是否匹配。仅有 Pi 登录提供方而没有端点时，离线检查无法确认适配，不会尝试登录或将其列为候选。保存后若通道文件损坏，例如直连 Responses 地址为空或模型槽格式无效，预检会返回 `channel-inspection-failed`，不影响其他正常通道。

### 按用途推荐（只读实验）

**独立开关**：`startAgentHost({ dataRoot, hub: { routePlanning: true } })` 仅增加 `route-plan` 和 `route-recheck`，可以查询已有路由的候选信息，不开放个人路由管理。空目录没有候选，也不会自动创建记录。若要在测试目录里创建示例，另加 `personalRoutes: true`。两个开关都作用于整个 Host，包括已有授权的远程调用者；“只读”仅指这两个新操作，不限制原有的其他命令。

**示例**：先用 A 保存一条带标签的路由，再用 B 预览、复查。以下假设测试通道 `one` 支持 Codex 直连和模型 `M`，保存返回 `updatedAt: 103`；实际复查应使用本次推荐返回的版本。

```jsonl
{"id":1,"op":"route-save","routeId":"first","channelId":"one","model":"M","backendIds":["codex"],"capabilities":["审查","代码"],"policy":{"contextWindow":128000}}
{"id":2,"op":"route-plan","criteria":{"capabilities":["审查"],"routeIds":["first","other"],"minContextWindow":64000}}
{"id":3,"op":"route-recheck","criteria":{"capabilities":["审查"],"routeIds":["first","other"],"minContextWindow":64000},"selection":{"routeId":"first","backendId":"codex","transport":"direct","expectedUpdatedAt":103}}
```

- `criteria.capabilities` 必填，须同时满足所有标签。首尾空白会去掉，区分大小写，不做模糊匹配。标签和可选 `routeIds` 各为 1–64 项，重复项保留首次出现的位置。
- 指定 `routeIds` 时只按这份清单查找（`order: "requested"`），缺失和标签不符分别报 `unknown-route`、`capability-mismatch`。省略时按保存顺序查找匹配标签的路由（`order: "stored"`），不列出其他用途。传空数组是错误，不表示全部。
- `minContextWindow` 是可选的正整数，单位为 token。只对照你记录的 `policy.contextWindow`；未填报 `context-unknown`，不够报 `context-insufficient`。不把费用和时延上限当作报价、测速或排序依据。不要发送提示词；传入不支持的条件或额外字段返回 `bad-request`。
- `candidates` 按顺序列出通过预检的路由，含 `routeId`、`updatedAt`、`channelId`、`model`、`transport`、`contextWindow`（可为 `null`）及可用 `backendIds`。`excluded` 只列 `routeId` 和失败 `reason`。`recommended` 是首条候选的首个适配后端；无候选时为 `null`，不执行 `fallback`。结果过大时请用 `routeIds` 限定范围。
- 复查时传回相同 `criteria`，把认可的 `recommended` 放进 `selection`。也可手选其他候选，使用该候选的 `routeId`、`transport`、`updatedAt`（作为 `expectedUpdatedAt`）和一个 `backendId`。只检查所选组合。路由更新或删后重建报 `route-conflict`，清单外后端报 `backend-not-allowed`，已不适配报 `channel-unfit`，传输变化且新通道能通过预检时报 `transport-changed`。失败后重新展示，等用户决定，不自动改选。

复查只返回这一刻的结果，**不启动、不授权、不锁定通道**。路由版本不覆盖共享通道内部的所有修改；例如改地址但协议仍兼容时，复查可能通过。两个操作不读会话正文、不探测远端、不改绑定。要在本地复验，进入 `runtime/agent-host` 运行 `node --test tests/route-plan.test.mjs tests/route-websocket.test.mjs`。

### 断线续接（实验能力）

**实际接口**：使用独立测试目录调用 `startAgentHost({ dataRoot, hub: { workRecovery: true } })`。和 A/B 一样，这是整个 Host 的开关，包含现有授权的远程调用者，不是用户间的隔离机制。默认 CLI 不开启。只想验证协议，在 `runtime/agent-host` 运行 `node --test tests/work-recovery.test.mjs` 即可。测试使用临时 Host、回环 WebSocket 和受控后端替身。

| 操作 | 用法 |
| --- | --- |
| `work-track` | 传已经打开的会话返回的 `key` 和 `instanceId`，收藏该实例对应的工作。Host 分配 `workId`；重复收藏同一引用不会更新原通道。普通 `open` 不会自动收藏。 |
| `work-list` | 只读本地索引和当前进程表，按 `lastActive` 倒序。`live` 为本机有实例，`offline` 为当前不在进程表中，`conflict` 为同名但工作目录不同。**离线不等于任务结束**。不探测后端。 |
| `work-check` | 传 `workId`。能附加时 `action: "attach"`，查到匹配历史时 `action: "resume"`；这两种都会给出一个 `checkId`。否则返回 `action: null` 和 `reason`，不发放确认。 |
| `work-recover` | 人工确认后传回 `workId`、`checkId`、原 `action` 以及 `confirm: true`。只允许另外传 `feed` 布尔值，不能携带输入、目标、工作目录或模式。成功返回与普通附加相同的**会话快照**，可能包含历史正文；`feed: true` 则取订阅描述。 |
| `work-forget` | 传 `workId` 和 `confirm: true`，只移除该收藏并使相关确认失效。不删除历史、不关闭原进程。重新收藏会得到新的 `workId`。 |

例如，已有授权客户端的 `call(op, fields)` 返回 `result`，`view` 为现有会话快照。以下 `confirmWithUser` 代表客户端自己的人工确认界面：

```js
const { workId } = await call('work-track', { key: view.key, instanceId: view.instanceId });
// 重新连接后，也可先从 await call('work-list', {}) 选取 workId。
const check = await call('work-check', { workId });
if (check.action && await confirmWithUser(check)) {
  const { action, checkId } = check;
  const restored = await call('work-recover', { workId, action, checkId, confirm: true });
  // 显示恢复的会话；不要重发之前的输入。
}
```

- **一次确认只用一次**。同一工作以最近一次成功检查为准；新检查开始即使旧确认失效。有效期 60 秒，重启作废。取消时不发确认即可。`work-conflict`、`work-busy`、连接中断或恢复失败后，先重新查看和检查，不要盲目重试。停止等待并不撤销已送达的请求。
- **检查有边界**。活跃实例只附加，不改为历史恢复。离线时使用 Claude/Codex 的单条目录查询或已完成发现的 `acp:dsh` 目录；可能调用本机 CLI 辅助进程，不提交模型输入。`history-not-found` 仅表示未查到；目录不可用、引用不匹配、时间不明、无法可靠检查分别报告。确认恢复时会再次核对目录和标识，只尝试原会话，容量已满不会逐出别的会话。恢复会走原后端的启动流程，不另行套用 Host 记住的权限模式；请在发送新输入前核对实际模型和权限。
- **通道核对不是锁定配置**。比对启动时的通道来源、标识和传输方式；不一致或无法核实会停止，不接受自动换绑。`null` 表示没有 Host 管理的通道，不代表后端原生设置未变。同一标识下的 endpoint、模型、原生登录或其他内部变化不能全部识别。不会把 A/B 的推荐当成会话已采用的路由。
- **数据范围**。单 Host 的 `work-index.json` 最多 256 条，保存工作 UUID、后端及会话 ID、目录的匹配摘要、通道标识和活动时间；不写完整路径、标题、消息、回执或凭据。活动时间在收藏和已跟踪实例正常退出时落盘，突然中断可能滞后。摘要用于匹配，并非路径加密。索引损坏会报 `work-store-failed`，不会用空表覆盖。

## 可选 DSH 对端与 MCP

每次创建 Agent 进程时，Host 会读取：

- `$DSH_HOME/dsh-go/ask.json`；
- 若未设置 `DSH_HOME`，则读取 `~/.dsh/dsh-go/ask.json`。

文件由 DSH Go 桥接端发布，只包含 DSH 的 `url` 和 `token`。读不到有效描述时，Agent 仍可正常运行，但不会注入 `dsh` MCP。DSH 可以晚于 Host 启动；之后新建的会话会发现它，已经运行的会话不会动态改变工具配置。

`ask_dsh` 默认单次调用最多等待 **150 秒**。若返回 `still-running`，使用返回的 `session_id` 和空 prompt 继续等待；取消工具或关闭 MCP 输入才会真正撤回工作。

## 数据与日志

默认目录：

```text
~/.dsh-go/agents/
├── host.json                 # 运行实例发现和认证信息，权限 0600
└── logs/agent-host.log       # 诊断日志，权限 0600
```

后端 debug/warn/stderr、安装输出同时写入 stderr 和日志文件。日志会移除已知密钥格式、URL 路径和查询参数；单文件达到 **2 MiB** 后轮转，只保留一个 `.1` 文件。日志写入失败不会中止 Host，只在 stderr 报告一次错误。

`--data` 只改变 Host 自身的数据目录，不会改变 Claude Code、Codex 等 CLI 维护登录凭据的目录；重启 Host 也不会替 CLI 自动登录。

## 开发与测试

```sh
cd runtime/agent-host
node --test tests/*.test.mjs
```

包本身没有运行时依赖，因此不需要 `npm install` 才能运行测试。修改 `lib/` 或 `bin/` 后，至少运行完整测试套件，并手动验证：

1. `node bin/dsh-go-agents.js --version`；
2. `node bin/dsh-go-agents.js serve --data <临时目录>`；
3. `status`、`stop` 和一个需要的 Agent backend 发现请求；
4. 若修改网关，再验证 `pair`/`devices` 的状态转换。

`tests/client-abc.test.mjs` 包括原版 CLI 与真实 DSH ACP 的端到端测试。全量测试需要可运行的 DSH CLI（已有直连与网关集成测试使用 `/usr/local/bin/dsh`），用临时 HOME 和回环服务验证，不需要真实模型密钥。协议测试不等同于手机实机验收。

### Vendor 代码

`runtime/agent-host/lib/vendor/agent-backends` 是从 [dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI) 打包的 Agent backend 产物；来源提交和摘要记录在随包的 `manifest.json`。更新应通过上游仓库中的 `runtime/lib/vendor-agent-backends.mjs` 流程生成，而不是手工覆盖 vendor 文件。Claude SDK 由安装操作独立放入数据目录。

## 目录结构

```text
runtime/agent-host/
├── bin/dsh-go-agents.js       # CLI 入口
├── lib/server.js              # HTTP/WS Host 与认证
├── lib/agents/                # Agent 发现、会话 Hub、channel、MCP
├── lib/gateway/               # Noise、配对、P2P、relay、wire
├── lib/remote/                # 远程账户和主机连接
├── lib/service/               # 后台安装、更新、停止、自启动
├── lib/hive/                  # 节点/房间数据流
└── tests/                     # Node test suite
```

## 许可证

本项目使用 [AGPL-3.0-only](runtime/agent-host/LICENSE)。vendor 产物和运行时安装的第三方组件仍受各自许可证约束；发布或重新打包时请保留对应的 `manifest.json` 与许可证文件。
