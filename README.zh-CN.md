<p align="center">
  <a href="https://github.com/Digital-Network-7/.github/blob/main/profile/README.zh-CN.md"><img src="https://raw.githubusercontent.com/Digital-Network-7/.github/main/profile/assets/DN7.svg" alt="DN7" width="72" height="72"></a>
</p>
<h1 align="center">DN7 Mini App · 微信小程序</h1>
<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

DN7 Mini App 是第七网络的手机端小程序，与已登录的 Server 账户共用主机、身份引用和设备状态。

> **离线开发阶段，尚未经过微信验证。** 当前测试在 Node 与独立的本地 DN7 Server 进程中运行。平台登录与真机终端尚未验收，小程序未发布。

## 已实现的客户端逻辑

- [资产列表](src/core/assets.ts)读取账户所属主机、关联身份和可选 Agent 指标。分组、搜索、收藏和最近成功连接的 12 台设备仅在内存中保留。Agent 在线状态不授予终端权限。
- [Server 接入](src/core/server.ts)在分页读取前后核对登录代次。只有设备及身份版本匹配、Relay 经独立批准的主机才能申请会话。首次签发结果丢失时仅查询一次状态，未使用的首张票据最多原子替换一次。
- [终端生命周期](src/core/terminal.ts)核对请求 ID、会话、尺寸及 256 KiB 输出窗口。仅在界面实际消费数据后累计回执。关闭、撤销和断线时释放连接，丢弃待发输入，禁止重放按键。
- [原始字节处理](src/core/binary.ts)支持触摸快捷键、跨帧 UTF-8、32 KiB 单帧、64 KiB 待写上限和无损十进制计数，运行时不依赖浏览器接口。

## 离线验证

使用 Node 24.17 或更高的 24.x 版本。[持续集成](.github/workflows/ci.yml)只安装开发依赖，无需平台运行时。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

[契约测试](tests/wire.test.mjs)直接使用 Core 中客户端方向的原始样例及反例。使用 `npm run sync:core -- ../DN7-Core` 刷新[测试样例](tests/fixtures/terminal-v1.json)。脚本先核对终端候选版本的精确提交，再读取文件。

## 本机 Server 验证

使用支持 Agent 设备列表的 DN7 Server 二进制运行[集成测试](scripts/test-server.mjs)。脚本在回环地址启动独立进程并创建临时数据库。两个一次性测试账户用于验证 101 台设备、分页、身份关联、账户隔离和登出。全程不连接 Relay 或真实主机。

```sh
npm run test:server -- ../DN7-Server/target/debug/dn7-server
```

## 后续范围

手机界面、平台传输与安全登录交接仍需独立联调并进行真机验证。已保存命令、完整终端模拟、授权 SFTP 浏览及编辑保留在后续计划中。

## 相关项目

[DN7 Web App](https://github.com/Digital-Network-7/DN7-WebApp/blob/main/README.zh-CN.md) · [DN7 Server](https://github.com/Digital-Network-7/DN7-Server/blob/main/README.zh-CN.md) · [DN7 Relay](https://github.com/Digital-Network-7/DN7-Relay/blob/main/README.zh-CN.md)

[查看全部项目](https://github.com/Digital-Network-7/.github/blob/main/profile/README.zh-CN.md) · [提交问题或建议](https://github.com/Digital-Network-7/DN7-MiniApp/issues)
