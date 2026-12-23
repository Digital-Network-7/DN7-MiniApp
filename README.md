<p align="center">
  <a href="https://github.com/Digital-Network-7"><img src="https://raw.githubusercontent.com/Digital-Network-7/.github/main/profile/assets/DN7.svg" alt="DN7" width="72" height="72"></a>
</p>
<h1 align="center">DN7 Mini App</h1>
<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

DN7 Mini App is the phone client for DN7. It shares saved hosts, identity references and device observations with the signed-in Server account.

> **Offline development. WeChat has not been exercised.** Current tests run in Node and an isolated DN7 Server process. There is no verified platform login, real-device terminal or published Mini Program.

## Implemented client logic

- [Inventory](src/core/assets.ts) reads account-scoped hosts, linked identities and optional Agent observations. Groups, search, favorites and the 12 most recently connected hosts stay in memory. An Agent observation confers no permission to open a terminal.
- [Server access](src/core/server.ts) validates the active login before and after loading pages. A device needs an exact identity and version match on a preapproved Relay. Lost ticket issuance permits one status lookup and at most one atomic replacement of an unused first ticket.
- [Terminal lifecycle](src/core/terminal.ts) checks the correlation ID, session, dimensions and 256 KiB output window. Credit follows display consumption. Closure, revocation and network loss release the connection and drop pending input. There is no input replay.
- [Raw byte handling](src/core/binary.ts) supports touch shortcuts, split UTF-8 sequences, 32 KiB frames, a 64 KiB input limit and lossless decimal counters without requiring browser APIs.

## Verify offline

Use Node 24.17 or newer in the 24.x series. The [workflow](.github/workflows/ci.yml) installs only development dependencies. No platform runtime is required.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

The [contract tests](tests/wire.test.mjs) run the original language-neutral Core examples and negative cases for the mobile client directions. Refresh the [fixtures](tests/fixtures/terminal-v1.json) with `npm run sync:core -- ../DN7-Core`. The script checks the precise terminal release candidate commit before reading any samples.

## Local Server check

With an Agent-aware DN7 Server executable, run the [integration test](scripts/test-server.mjs). It creates its own temporary database and loopback process. Two disposable accounts exercise 101 devices, paging, linked identities, account isolation and logout. No Relay or live machine is contacted.

```sh
npm run test:server -- ../DN7-Server/target/debug/dn7-server
```

## Remaining scope

A phone interface, platform transport and secure account handoff need separate integration and real-device validation. Saved commands, full terminal emulation and authorized SFTP browsing and editing remain planned.

## Related projects

[DN7 Web App](https://github.com/Digital-Network-7/DN7-WebApp) · [DN7 Server](https://github.com/Digital-Network-7/DN7-Server) · [DN7 Relay](https://github.com/Digital-Network-7/DN7-Relay)

[All DN7 projects](https://github.com/Digital-Network-7) · [Questions and suggestions](https://github.com/Digital-Network-7/DN7-MiniApp/issues)
