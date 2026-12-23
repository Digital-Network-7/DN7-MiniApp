<p align="center">
  <a href="https://github.com/Digital-Network-7"><img src="https://raw.githubusercontent.com/Digital-Network-7/.github/main/profile/assets/DN7.svg" alt="DN7" width="72" height="72"></a>
</p>
<h1 align="center">DN7 Mini App</h1>
<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

DN7 Mini App is the phone client for DN7. It shares saved hosts, identity references and device observations with the signed-in Server account.

> **Offline development. WeChat has not been exercised.** Current tests run in Node and an isolated DN7 Server process. There is no verified platform login, real-device terminal or published Mini Program.

## Mobile workspace

The [native page](src/pages/hosts/index.wxml) opens on **My devices**. Search by name, host, group or tag. Each page shows up to 18 devices. Authorized SSH hosts have a connect button. Agent entries show health only. The [icon](src/assets/dn7.png) comes from [DN7 Design](https://github.com/Digital-Network-7/DN7-Design/blob/main/icons/Mini/DN7-512.png).

The [terminal](src/runtime/workspace.ts) opens at 42 columns by 22 rows. Input is masked by default. Send submits one line plus Return. Ctrl, arrow keys, Tab, Escape and Backspace send explicit key sequences. The input rejects pasted control bytes and multiple lines. Returning to the device list, hiding the page or backgrounding the app closes the terminal. Hiding also clears the device list, search, favorites, recents, draft and displayed output.

The [text viewport](src/core/screen.ts) handles split UTF-8, basic wide and combining characters, cursor movement, erase, scrolling and the alternate buffer. It discards escape strings and never acts on links or clipboard instructions. It currently omits color, selection, scrollback and general full-screen application support.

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

## Native bundle

`npm run build` writes the native sources to `dist/` in disconnected mode. This remains the default even if a local configuration exists. [Page tests](tests/page.test.mjs) use injected render and transport callbacks. They verify completion-based flow control, shutdown, stale callbacks, revocation and account isolation without opening a platform runtime.

For an isolated integration build only, put reviewed **public endpoints** in an ignored `config.local.json` following [the example](config.example.json), then run `npm run build:configured`. The [validator](scripts/destinations.mjs) accepts a single HTTPS origin and up to 16 exact WSS destinations on separate hosts. Keep all passwords, tokens, cookies and keys out of this file and the bundle. A configured build does not establish a login.

The [adapter](src/runtime/native.ts) expects an authenticated account transport, secure randomness and socket callbacks supplied by the host. The account handoff, session isolation, origin checks, redirect behavior, TLS policy and actual platform capabilities still require verification before enabling a real account. No browser session is copied to the phone.

## Local Server check

With an Agent-aware DN7 Server executable, run the [integration test](scripts/test-server.mjs). It creates its own temporary database and loopback process. A Node port connects the page controller to two disposable accounts and exercises 101 devices, two API pages, six mobile pages, linked identities, search, favorites, background cleanup, account isolation and logout. This check contacts no Relay or live machine.

```sh
npm run test:server -- ../DN7-Server/target/debug/dn7-server
```

## Local terminal check

An optional [Node integration test](scripts/test-terminal.mjs) connects the page controller to the real [Relay laboratory](https://github.com/Digital-Network-7/DN7-Relay/tree/main/tools/lab). Use a local Agent-aware Server and the Relay binaries built with the lab tools. Run as an unprivileged user on Linux or macOS with Python 3 and OpenSSH server installed. The laboratory needs the loopback ports 18700, 17443, 18443, 19090 and 19443 free.

```sh
npm run test:terminal -- ../DN7-Relay/tools/lab/integrated.py ../DN7-Server/target/debug/dn7-server ../DN7-Relay/target/debug
```

The [test adapter](scripts/terminal-fixture.mjs) starts a fresh laboratory, uses its temporary account and verifies both its private trust root and exact Relay certificate. Only loopback destinations are accepted. The OpenSSH daemon runs a fixed test program. The launcher removes the private test directory on exit.

Four real sessions cover a 42 × 22 PTY, split Unicode, Ctrl+C, 1 MiB of output, exit code 7, loss of one issuance response, a single ticket replacement, owner revocation, background release and logout during an active session. The Node adapter simulates screen completion and the lost HTTP response. WeChat and its device APIs remain untested.

## Remaining scope

The page and transport still need a verified platform sign-in and real-device acceptance. Saved commands, full terminal emulation and authorized SFTP browsing and editing remain planned.

## Related projects

[DN7 Web App](https://github.com/Digital-Network-7/DN7-WebApp) · [DN7 Server](https://github.com/Digital-Network-7/DN7-Server) · [DN7 Relay](https://github.com/Digital-Network-7/DN7-Relay)

[All DN7 projects](https://github.com/Digital-Network-7) · [Questions and suggestions](https://github.com/Digital-Network-7/DN7-MiniApp/issues)
