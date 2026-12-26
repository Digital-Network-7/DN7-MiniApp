<p align="center">
  <a href="https://github.com/Digital-Network-7/.github/blob/main/profile/README.zh-CN.md"><img src="https://raw.githubusercontent.com/Digital-Network-7/.github/main/profile/assets/DN7.svg" alt="DN7" width="72" height="72"></a>
</p>
<h1 align="center">DN7 Mini App · 微信小程序</h1>
<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

DN7 Mini App 是第七网络的手机端小程序，与已登录的 Server 账户共用主机、身份引用和设备状态。

> **离线开发阶段，尚未经过微信验证。** 页面测试运行在 Node 中，联调仅使用隔离的本机回环进程。平台登录与真机终端尚未验收，小程序未发布。

## 账户与用户名

[个人页](src/pages/hosts/account.wxml)可修改用户名，查看年度次数和 30 天保护期，或换回一次。提前释放需确认确切地址。[离线注册流程](src/core/account.ts)依赖可信身份适配器，验证辅助邮箱后单独设置密码。验证码、登录密码及授权凭证不写入页面数据。默认构建未连接平台登录，联调仅使用 Node、临时 Server 和内存适配器。

老用户可在注册前选择**绑定已有账号**。输入自己在 WebApp 生成的绑定码，核对完整地址后确认。批准页面仅显示供网页回填的 8 位确认码。请保持页面打开，离开时清除确认码并尝试取消申请。两端共用最长两分钟的期限。网页确认后，再使用全新的平台凭证登录原账号。离线联调覆盖主动取消、旧会话失效和 UID 保持不变。

## 私有网络

本机联调的[私有网络页面](src/pages/hosts/networks.wxml)与 WebApp 共用 [Server 私网接口](https://github.com/Digital-Network-7/DN7-Server/blob/main/docs/networks.zh-CN.md)。创建时固定分区，支持查看到期冻结清单、调整保留顺序、核对目标后删除配置。超过五分钟、跨越会员提醒或到期时点、写入结果不确定时，需要重新获取清单。页面拒绝旧操作，不会自动重复提交。

在**设备申请**里选择已确认待命的 Agent，核对名称和标识后提交。刷新后可查看 Relay 回执。回执只表示节点已处理通知。设备离线或私网冻结后仍可撤回申请。申请分多页时，选择器会按当前私网版本排除其他页已申请的设备。旧版 Server 暂不支持跨页核对时，仍可撤回列表中的申请。

私网配置不会创建数据连接或发起 SSH。设备接入和流量转发尚未开放。默认离线构建不发出请求。设备列表保留收藏和最近使用次序，同等收藏状态下优先显示 Agent。

## Agent 历史与告警

账号累计绑定的 Agent 数量不限，每批最多读取 128 台。使用**下一批 Agent**或**返回首批**切换。搜索覆盖当前批次的 Agent 和 SSH 主机。申请加入私网时会单独检查其他批次的在线待命设备。 同一前台会话中，翻批不会清除其他批次的收藏。

在已绑定的 Agent 上点「历史与告警」才读取带时间的快照，设备列表不会预取历史。[设备面板](src/runtime/monitor.ts)核对安装、登录与策略版本。首次开启要求在线 Agent 已允许本地采样，并由所有者明确确认。CPU、内存和根磁盘可分别设置阈值。停止记录将结束当前告警，Server 在七天后清理到期的采样和已结束告警。

可选最近一小时、一天或一周，按北京时间由新到旧显示，每页最多八个时段。未采集的区间留空。主机收发字节只计算可比区间，与套餐用量分开统计。账户变化、切入后台或两分钟未刷新后清空面板，保存结果不明时须重新读取。仅 SSH 的设备没有监控入口。当前用 Node 验证页面控制器与本机 Server，原生渲染和平台登录仍待验证。

## 手机工作区

[原生页面](src/pages/hosts/index.wxml)默认打开「我的设备」，可以按名称、主机、分组或标签搜索，每页最多 18 台设备。已获授权的 SSH 主机显示连接按钮，Agent 展示最近刷新的运行状态和待命快照。[图标](src/assets/dn7.png)来自 [DN7 Design](https://github.com/Digital-Network-7/DN7-Design/blob/main/icons/Mini/DN7-512.png)。

[终端](src/runtime/workspace.ts)使用 42 列、22 行视口。输入内容默认隐藏，提交时发送单行文本和回车。Ctrl、方向键、Tab、Esc 和退格键经独立快捷键发送，拒绝粘贴控制字符和多行文本。返回列表、隐藏页面或切入后台都会结束连接。隐藏后还会清空设备、搜索、收藏、最近连接、草稿和屏幕输出。

[文本视口](src/core/screen.ts)支持跨帧 UTF-8、基本宽字符和组合字符、光标移动、擦除、滚动及备用缓冲区。转义字符串会被丢弃，终端输出无权打开链接或操作剪贴板。颜色、选择、历史回滚和完整全屏应用支持仍在计划中。

## 编辑主机和登录身份

点已有 SSH 记录的「编辑主机」或设备工具栏的「身份」。[编辑器](src/runtime/editor.ts)支持名称、域名或 IP 地址、端口、分组、每行一个标签，以及选择同一账户的登录身份。身份列表支持按名称、用户名或编号尾号搜索。身份编辑只修改名称、用户名和认证方式。密码、私钥、新建、删除及 Agent 配置均不在此表单内。

保存前请核对规范化后的内容和关联范围。[更新控制器](src/core/inventory.ts)校验当前登录，按已核对的版本设置 `If-Match`，保存后验证新版本。修改主机时，若关联了身份，会在提交前后分别复核该身份。Server 的原子版本条件只覆盖当前编辑记录，两条记录之间不提供联合版本锁。

版本冲突时可查看保留的草稿。保存结果未知时点「核对保存结果」只读取当前内容，不会再次发送 PUT。返回设备会刷新列表及连接许可。明确舍弃、更换账户或切到后台都会清除草稿。请求已发出时请重新加载确认结果。请勿把密码或密钥填进这些普通信息字段。

## SSH 主机密钥复核

在已关联登录身份的 SSH 主机下选择**主机密钥**，尚无终端权限时也能复核。[复核页面](src/pages/hosts/hostkeys.wxml)与[可移植控制器](src/core/hostkeys.ts)只读取选中的主机。请通过独立于 DN7 的可信来源核对完整的 Ed25519 SHA-256 指纹。候选指纹由运维人员提供，Relay 仍会在请求凭据前核验目标的实际密钥。候选发生变化时，页面数据中保留上次已接受的目标。请同时核对主机和身份的标识、版本、地址与端口。

先选择**复核主机密钥**，仅在所有信息一致后再点**已核对一致，确认信任**。撤销受信密钥需单独二次确认。选择**重新读取**获取当前记录，返回列表时重新载入目录。页面隐藏时清空预览、停止未完成的页面操作并作废旧的事件标记。

待确认、已变化或已撤销的密钥可以确认，受信密钥可以撤销。每次提交只接受当前展示的记录，用完即失效。客户端在操作前后复核登录状态，并在 `If-Match` 中发送带双引号的复核版本。发生冲突或回复丢失后请主动重新读取。客户端不会自动重发 PUT、申请票据或发起连接。

进入复核会作废旧的访问句柄。重新载入目录后，终端、文件操作需分别申请授权。已登记设备必须匹配当前受信记录。首次明确返回 `not_found` 时，仅在 Server 独立授权的前提下保留旧设备的使用方式。见过记录后再遇 404、版本回退或同版本内容冲突都将阻断操作。当前账户的历史观察仅在内存中跨刷新保留，切换账户时清除，客户端不持久化信任。

原始 UTF-8 正文上限为 4096 字节。重复字段、非规范目标、弱或冲突的版本标识以及内容不匹配的回复均会被拒绝。DNS A-label 需要注入 IDNA 校验器，可参照 [Node 测试适配器](scripts/destinations.mjs)。离线原生构建缺少该能力时会拒绝此类名称。

## 个人快捷指令

在已连接终端清空输入框、取消 Ctrl 后，打开「快捷指令」。[指令选择器](src/runtime/snippets.ts)按需从当前账户读取列表，支持按名称搜索，每页展示八个名称。点「查看」核对完整内容、主机、端口与身份，在 30 秒内确认后填入本机输入框。填入前再次核对记录、版本和登录状态。内容变化、页面隐藏、连接结束或预览超时都会清除本次选择。

填入时不会发送任何终端字节。另点「发送 ↵」才会发送当前草稿和回车，请先核对目标与内容。指令以可读文本保存在 Server 中，请勿保存密码、密钥或令牌。增删改请在网页端完成。宿主缺少所需的 Unicode 检查能力时，不加载相关文本。

## 个人方案

[个人方案](src/core/membership.ts)以人民币列出月费和年费。当前方案和权益对比都按方案显示带宽和调度标签。下表括号内的实际带宽和调度顺序仅供查阅，页面不显示这些数值和顺序。

| 方案 | 带宽 | 调度 |
| --- | --- | --- |
| Free | 高速（10 Mbps） | 常规（第三顺序） |
| Pro | 极速（30 Mbps） | 优先（第二顺序） |
| Ultra | 极速（30 Mbps） | 优先（第一顺序） |

页面按服务端公布的额度显示月高速流量。如果配置了超额限速，页面会提示「超额后限速」，不显示具体速率。字节计数保留完整精度，未上报的用量保持未知。

打开页面时，客户端读取 `/api/v1/account/membership`，再核对当前登录与有效方案。五分钟、方案到期或 UTC 跨月任一条件先到即需刷新。页面只读，未开放购买与订阅。

## 已实现的客户端逻辑

- [资产列表](src/core/assets.ts)读取账户所属主机、关联身份和可选 Agent 指标。分组、搜索、收藏和最近成功连接的 12 台设备仅在内存中保留。Agent 在线状态不授予终端权限。
- **待命快照**从 `/api/v1/agent/routes` 读取。只有在线且设备与安装标识同时匹配，才能显示「待命就绪」。记录缺失、安装已更换、重复或响应格式错误时，待命状态标为未确认。点「刷新」更新快照。
- [Server 接入](src/core/server.ts)在分页读取前后核对登录代次。只有设备及身份版本匹配、Relay 经独立批准的主机才能申请会话。首次签发结果丢失时仅查询一次状态，未使用的首张票据最多原子替换一次。
- [终端生命周期](src/core/terminal.ts)核对请求 ID、会话、尺寸及 256 KiB 输出窗口。仅在界面实际消费数据后累计回执。关闭、撤销和断线时释放连接，丢弃待发输入，禁止重放按键。
- [原始字节处理](src/core/binary.ts)支持触摸快捷键、跨帧 UTF-8、32 KiB 单帧、64 KiB 待写上限和无损十进制计数，运行时不依赖浏览器接口。
- 64 KiB 限额同时计入待发输入和原生发送成功后约一至两秒内的字节数。超限时整次拒绝，保留草稿和 Ctrl 状态，请先核对远端已有内容再决定是否发送。V1 只确认终端输出。SSH 写入缓慢时，仍可能因积压或超时断开。

## 离线验证

使用 Node 24.17 或更高的 24.x 版本。[持续集成](.github/workflows/ci.yml)只安装开发依赖，无需平台运行时。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

[契约测试](tests/wire.test.mjs)直接使用 Core 中客户端方向的原始样例及反例。使用 `npm run sync:core -- ../DN7-Core` 刷新[测试样例](tests/fixtures/terminal-v1.json)。脚本核对终端候选版的精确提交，以及它与 Transfer V1 `12da7398` 的祖先关系。[65 份文件样例](tests/fixtures/transfer-v1.json)与 WebApp 使用相同的请求、签发、状态和目录列表原始 JSON。

同一命令会核对 Core `00cd1a50` 的祖先关系并刷新 [94 份 SSH 主机密钥样例](tests/fixtures/host-keys-v1.json)。[测试](tests/host-keys.test.mjs)分别使用复核与决策解析器读取原文。

## 文件任务授权

[Transfer V1](src/core/transfer/control.ts)独立核对文件权限、设备版本、身份版本、操作和单独批准的 HTTPS 主机。控制器绑定当前登录代次，使用 CSRF 与幂等键发起一次申请。签发响应丢失后，沿用同一幂等键及原始正文查询。取消操作只针对已核对的任务标识，提交结果未确定时只读复核。

[协议测试](tests/transfer-wire.test.mjs)验证 UTF-8 路径、地址规范、精确字节数与状态单调性。[授权测试](tests/transfer-control.test.mjs)覆盖响应丢失、撤权与登录切换。原生界面没有文件操作入口，仍需验证平台的私有存储、重定向限制、凭据隔离和真机行为。

[可移植任务控制器](src/core/transfer/task.ts)支持目录列表、下载和仅限新建的上传，每份授权只执行一次操作。[流式接口](src/core/transfer/data.ts)每块至多 64 KiB，核对精确长度与文件结束标记后才发送上传的最后一块。下载先写入独立暂存区，Server 确认完整交付后才能发布。上传进度以服务端确认的字节数为准。PUT 响应丢失后只查状态，结果未明时保留任务标识，避免重复写入。本机同名冲突、发布结果未知和清理未完成分别报告。

## 原生构建

`npm run build` 将原生应用代码生成到 `dist/`。即使存在本地配置，默认构建依旧关闭网络。[页面测试](tests/page.test.mjs)通过注入渲染与传输回调，离线验证渲染完成后的流量回执、关闭、过期回调、撤销和账户隔离。

独立联调时才需要参照[示例](config.example.json)把已审核的**公开服务地址**写入已忽略的 `config.local.json`，运行 `npm run build:configured`。[校验器](scripts/destinations.mjs)接受一个 HTTPS 来源和最多 16 条精确的 WSS 地址，Relay 与账户服务必须使用不同主机。配置和构建产物都不能包含密码、令牌、Cookie 或密钥。配置地址不会自动登录。

[适配器](src/runtime/native.ts)依赖宿主提供已认证的账户传输、安全随机数与套接字回调。接入真实账户前还需验证平台登录交接、会话隔离、来源校验、重定向处理、TLS 策略和真机能力。浏览器会话不复制到手机。

## 本机 Server 验证

使用支持 Agent 设备列表与个人方案的 DN7 Server 二进制运行[集成测试](scripts/test-server.mjs)。脚本在回环地址启动独立进程并创建临时数据库。通过 Node 适配器让页面控制器接入两个一次性账户，验证 101 台设备、两页 API、六页移动端列表、身份关联、个人方案、搜索、收藏、主机并发修改、身份编辑、写入响应丢失、后台清理、账户隔离和登出。此测试不连接 Relay 或真实主机。

```sh
npm run test:server -- ../DN7-Server/target/debug/dn7-server
npm run test:enrollment -- ../DN7-Server/target/debug/dn7-server
```

## 本机待命验证

[待命验证脚本](scripts/test-standby.py)复用本机的 [Agent 联调工具](https://github.com/Digital-Network-7/DN7-Agent/tree/main/tools/local/lab)，需要 Linux 或 macOS 和 Python 3。先构建 Server 与 Relay，再在 DN7-Agent 运行 `cargo build --locked -p dn7-agent-local --bins --examples` 构建 Agent 与材料生成器。预留回环端口 18444、18446、17446、19092。已验证的组合为 Server `0d4d528`、Relay `e2f34a3`、Agent `ab2e3e0`。

```sh
npm run test:standby -- ../DN7-Agent/tools/local/lab \
  ../DN7-Server/target/debug/dn7-server ../DN7-Relay/target/debug/dn7-relay \
  ../DN7-Agent/target/debug/dn7-agent-local ../DN7-Agent/target/debug/examples/provision
```

在命令末尾追加 `--networks` 并预留回环端口 18448，可从移动端页面发起申请，核对独立 Relay 进程的回执并撤回申请。

测试使用两个一次性账户、临时数据库和独立的本机证书，验证设备离线、在线且未连接 Relay、待命就绪三个状态，检查另一账户不可见，撤销后原账户不再显示设备。临时会话仅经私有管道交给 Node 测试适配器。应用构建产物中不含账户凭据。

## 本机终端验证

可选的 [Node 集成测试](scripts/test-terminal.mjs)将页面控制器接入真实的 [Relay 测试环境](https://github.com/Digital-Network-7/DN7-Relay/tree/main/tools/lab)。需先构建支持 Agent 和个人快捷指令的本机 Server，以及含测试工具的 Relay 二进制。使用装有 Python 3 和 OpenSSH 服务端的 Linux 或 macOS 普通账户，保持回环端口 18700、17443、18443、19090、19443 空闲。

```sh
npm run test:terminal -- ../DN7-Relay/tools/lab/integrated.py ../DN7-Server/target/debug/dn7-server ../DN7-Relay/target/debug
```

[测试适配器](scripts/terminal-fixture.mjs)每次启动独立环境，使用临时账户，同时校验专用测试根和 Relay 证书原文。仅允许回环地址，OpenSSH 只能运行固定的测试程序。启动器退出时移除私有临时目录。

四次真实会话覆盖 42 × 22 PTY、快捷指令填入后显式发送前零输入、分段中文、Ctrl+C、1 MiB 输出、退出码 7、票据签发结果丢失后的单次替换、持有人撤销、切后台释放和在线登出。Node 适配器模拟屏幕更新完成回调与一次 HTTP 响应丢失，微信环境与真机接口仍未验证。

## 本机 SFTP 验证

[文件联调脚本](scripts/test-files.mjs)复用前述终端环境，另需安装 OpenSSH 的 `sftp-server`，并预留回环端口 17445、18445、19091。已验证的组合为 Server `0d4d528`、Relay `e2f34a3`，Relay 联调工具与二进制取自同一次提交。

```sh
npm run test:files -- ../DN7-Relay/tools/lab/integrated.py ../DN7-Server/target/debug/dn7-server ../DN7-Relay/target/debug
```

[Node 测试适配器](scripts/file-fixture.mjs)核对文件角色的独立信任根与叶证书原文。测试覆盖中文目录与文件、空文件、1 MiB 加 17 字节完整往返、远端与本机同名保护、持有人取消和登出，并对真实响应模拟 PUT 回执丢失与下载尾部截断。所有本机写入均在临时目录内完成。本项验证可移植任务控制器与真实 Server、Relay、OpenSSH 的配合，平台文件选择器和存储接口仍未验证。

## 本机 SSH 主机密钥验证

沿用 SFTP 回环环境，使用 Server `0d4d528` 与 Relay `e2f34a3`。[Node 测试脚本](scripts/test-host-keys.mjs)通过 `--host-keys --files --metered` 启动本机测试环境。测试脚本从一次性测试目录独立获取预期指纹，页面仅从 Server 获取候选记录。

```sh
npm run test:host-keys -- ../DN7-Relay/tools/lab/integrated.py ../DN7-Server/target/debug/dn7-server ../DN7-Relay/target/debug
```

初始终端和文件操作都没有权限。脚本丢弃第一次真实 PUT 成功回执，再主动读取记录，随后通过 SFTP 列出目录、打开固定测试 PTY、在会话中撤销信任、重新确认并最终撤销，最后检查登出清理。四次决定期间，终端和文件角色仅分别收到一次独立的签票申请。页面由 Node 注入接口驱动，未验证微信环境和真机。

## 后续范围

页面与传输层仍需完成平台安全登录和真机验收。手机端维护快捷指令、完整终端模拟、原生 SFTP 浏览及编辑保留在后续计划中。

## 相关项目

[DN7 Web App](https://github.com/Digital-Network-7/DN7-WebApp/blob/main/README.zh-CN.md) · [DN7 Server](https://github.com/Digital-Network-7/DN7-Server/blob/main/README.zh-CN.md) · [DN7 Relay](https://github.com/Digital-Network-7/DN7-Relay/blob/main/README.zh-CN.md)

[查看全部项目](https://github.com/Digital-Network-7/.github/blob/main/profile/README.zh-CN.md) · [提交问题或建议](https://github.com/Digital-Network-7/DN7-MiniApp/issues)
