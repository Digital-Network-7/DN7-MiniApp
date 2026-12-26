<p align="center">
  <a href="https://github.com/Digital-Network-7"><img src="https://raw.githubusercontent.com/Digital-Network-7/.github/main/profile/assets/DN7.svg" alt="DN7" width="72" height="72"></a>
</p>
<h1 align="center">DN7 Mini App</h1>
<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

DN7 Mini App is the phone client for DN7. It shares saved hosts, identity references and device observations with the signed-in Server account.

> **Offline development. WeChat has not been exercised.** Page tests run in Node. The integration checks use isolated loopback processes. There is no verified platform login, real-device terminal or published Mini Program.

## Account and username

[Account settings](src/pages/hosts/account.wxml) support annual name changes and a single return during the 30-day hold. An early release requires the exact address shown. The [offline enrollment flow](src/core/account.ts) requires a trusted assertion provider, a verified external email and a separate password. Credentials are kept out of page data. The default build has no platform login provider. The Node-only test uses an isolated Server and an in-memory adapter.

For an existing account, select **Link existing account** before registration. Type the link code from your own WebApp, verify the full address and approve it. Only the second eight-character code appears in the approval view. Keep that page open until you confirm in the original browser. Leaving the page clears the code and requests cancellation. Approval does not sign you in. After browser confirmation, use a fresh platform assertion to sign in to the same account. Both steps share a maximum of two minutes. The offline fixture covers cancellation, old-session revocation and a stable UID.

## Private networks

[Private networks](src/pages/hosts/networks.wxml) in the local fixture use the [Server network API](https://github.com/Digital-Network-7/DN7-Server/blob/main/docs/networks.md) shared with WebApp. Choose a permanent region, preview freezes at subscription expiry, change retention order, or remove a configuration after confirming the exact target. Reopen the panel after five minutes, a membership boundary or a lost write confirmation. It discards stale actions and never replays a write automatically.

Open **Device requests** to select an Agent with confirmed standby. Review its name and identifier before submitting. Refresh for the Relay receipt. A receipt confirms delivery of the notice. You can withdraw an existing request even after the device goes offline or the network freezes. For a list with multiple pages, the picker checks the current revision across the network to exclude requests on other pages. If an older Server lacks that check, you can still withdraw listed requests.

No configuration starts a socket or an SSH session. Packet forwarding and device admission are disabled. The disconnected default build makes no calls. The workspace lists Agent devices before SSH hosts within the same favorites group.

## Agent history and alerts

An account can keep more Agent devices than one listener has active slots. The workspace loads up to 128 at a time. Select **下一批 Agent** to continue and **返回首批** to restart. Search covers the current Agent batch and your SSH hosts. Private network requests also check for eligible online devices outside the current batch. Favorites persist across batches in the same foreground session.

Open **历史与告警** on a paired Agent to load a time-stamped snapshot. The list itself never requests history. The [device panel](src/runtime/monitor.ts) checks the installation, owner session and policy version. Only an online Agent with local metrics enabled can start recording after explicit confirmation. CPU, memory and root disk thresholds are independent. Stopping recording closes open alerts. The Server expires samples and closed episodes after seven days.

Choose one hour, one day or one week. Each page shows up to eight intervals, newest first, in Beijing time. Missing values remain unknown. Host byte totals cover comparable intervals only and stay separate from subscription usage. The panel clears on account change, backgrounding or two minutes without reload. A lost save response requires a fresh read. SSH-only devices have no monitoring action. Node exercises the page controller and local Server. Native rendering and platform login remain unverified.

## Mobile workspace

The [native page](src/pages/hosts/index.wxml) opens on **My devices**. Search by name, host, group or tag. Each page shows up to 18 devices. Authorized SSH hosts have a connect button. Agent entries show the latest observations and standby snapshot. The [icon](src/assets/dn7.png) comes from [DN7 Design](https://github.com/Digital-Network-7/DN7-Design/blob/main/icons/Mini/DN7-512.png).

The [terminal](src/runtime/workspace.ts) opens at 42 columns by 22 rows. Input is masked by default. Send submits one line plus Return. Ctrl, arrow keys, Tab, Escape and Backspace send explicit key sequences. The input rejects pasted control bytes and multiple lines. Returning to the device list, hiding the page or backgrounding the app closes the terminal. Hiding also clears the device list, search, favorites, recents, draft and displayed output.

The [text viewport](src/core/screen.ts) handles split UTF-8, basic wide and combining characters, cursor movement, erase, scrolling and the alternate buffer. It discards escape strings and never acts on links or clipboard instructions. It currently omits color, selection, scrollback and general full-screen application support.

## Edit a host or login identity

Choose **编辑主机** on an existing SSH row or **身份** in the device toolbar. The [editor](src/runtime/editor.ts) supports name, raw DNS or IP address, port, group, one tag per line and an optional reference to an identity from the same account. Search identities by name, username or identifier suffix. Identity editing changes the name, username and authentication method only. Passwords, private keys, new records, deletion and Agent configuration are outside this form.

Review the normalized values and affected references before saving. The [update controller](src/core/inventory.ts) checks the login, uses the reviewed revision in `If-Match` and verifies the next revision. Host updates also reread the selected identity before and after saving. Server applies its atomic version check to the edited record. It does not lock two records together.

A conflicting revision preserves the draft for inspection. A lost result offers a read-only check without issuing another PUT. Returning from the editor reloads the catalog and connection permissions. Explicit discard, a changed account or backgrounding clears the draft. If a request was already sent, reload to check its outcome. Do not place passwords or keys in public metadata.

## SSH host key review

Choose **主机密钥** on an SSH row with a linked login identity, even if terminal access is unavailable. The [review page](src/pages/hosts/hostkeys.wxml) and [portable controller](src/core/hostkeys.ts) read only the selected host. Compare its entire Ed25519 SHA-256 fingerprint with a trusted source independent of DN7. The operator supplied the proposal. Relay still verifies the actual key before requesting credentials. A changed proposal includes the last accepted target. Check both host and identity IDs, versions, address and port.

Choose **复核主机密钥** and then **已核对一致，确认信任** only after all values match. A trusted key has a separate two-step withdrawal. Choose **重新读取** for a fresh review. Returning reloads the inventory. Hiding the page clears the preview, abandons any pending event and invalidates all selection tokens.

Use the exact displayed review to confirm a pending, changed or revoked key, or to withdraw a trusted key. A decision consumes that selection. The client verifies the signed-in account on both sides of the request and requires the strong, quoted review version in `If-Match`. A conflicting or lost reply requires a deliberate reread. The client never repeats the PUT, requests a ticket or opens a connection as part of that decision.

Opening a review invalidates earlier access handles. Reload the catalog and request terminal or file access separately. Only an exact current trusted profile can pass the check for an enrolled device. An exact first `not_found` error preserves older operator assignments only when Server independently grants access. A later 404, rollback or conflicting revision fails closed. Private in-memory observations remain across reloads for the current owner and are cleared on account change. There is no persistent trust store.

The original UTF-8 body is limited to 4096 bytes. Duplicate fields, noncanonical targets, weak or conflicting validators and mismatched replies fail validation. DNS A-labels require an injected IDNA validator such as the [Node test adapter](scripts/destinations.mjs). The disconnected native build rejects them without that support.

## Personal snippets

Open **快捷指令** in an active terminal with an empty draft and Ctrl released. [The selector](src/runtime/snippets.ts) reads the account library on demand, shows eight names per page and searches by name. Choose **查看** to review the full command, host, port and identity. Confirm within 30 seconds to fill the local input. The client rechecks the record, revision and current login before filling. A changed record, hidden page, lost session or expired review clears the selection.

Filling sends zero terminal bytes. Pressing **发送 ↵** separately sends the current draft and Return. Review the destination and text first. The Server stores snippets in readable form. Keep passwords, keys and tokens out of snippets. Manage saved entries in the Web App. If a host lacks the required Unicode safety checks, the client will not load the affected text.

## Personal plans

The [personal plans page](src/core/membership.ts) lists monthly and yearly prices in RMB. The current plan summary and comparison both display bandwidth and scheduling labels by plan. The rates and scheduling order in parentheses are for reference only and do not appear in the app.

| Plan | Bandwidth | Scheduling |
| --- | --- | --- |
| Free | High speed (10 Mbps) | Standard (third) |
| Pro | Ultra speed (30 Mbps) | Priority (second) |
| Ultra | Ultra speed (30 Mbps) | Priority (first) |

The page shows the monthly high-speed allowance when the server publishes one. If the server sets an overage rate, the page indicates that speeds drop after the allowance runs out and omits the rate. Byte counts remain exact decimal strings. Missing figures stay unknown.

The client reads `/api/v1/account/membership` on demand and rechecks the login and active plan. Refresh after five minutes, expiry or a UTC month boundary, whichever comes first. There is no checkout or subscription action.

## Implemented client logic

- [Inventory](src/core/assets.ts) reads account-scoped hosts, linked identities and optional Agent observations. Groups, search, favorites and the 12 most recently connected hosts stay in memory. An Agent observation confers no permission to open a terminal.
- **Standby** is a read-only snapshot from `/api/v1/agent/routes`. A ready result needs an online device with the same device and installation IDs. Missing, replaced, duplicated or malformed records cannot show readiness. Tap Refresh to update the snapshot.
- [Server access](src/core/server.ts) validates the active login before and after loading pages. A device needs an exact identity and version match on a preapproved Relay. Lost ticket issuance permits one status lookup and at most one atomic replacement of an unused first ticket.
- [Terminal lifecycle](src/core/terminal.ts) checks the correlation ID, session, dimensions and 256 KiB output window. Credit follows display consumption. Closure, revocation and network loss release the connection and drop pending input. There is no input replay.
- [Raw byte handling](src/core/binary.ts) supports touch shortcuts, split UTF-8 sequences, 32 KiB frames, a 64 KiB input limit and lossless decimal counters without requiring browser APIs.
- The 64 KiB limit includes pending input and bytes sent in the last one to two seconds, counted after the native send callback. An over-limit submission sends nothing and keeps the draft and Ctrl selection for review. Check the remote line before sending again. V1 acknowledges only output. A slow SSH connection can still close because of a backlog or timeout.

## Verify offline

Use Node 24.17 or newer in the 24.x series. The [workflow](.github/workflows/ci.yml) installs only development dependencies. No platform runtime is required.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

The [contract tests](tests/wire.test.mjs) run the original language-neutral Core examples and negative cases for the mobile client directions. Refresh the [fixtures](tests/fixtures/terminal-v1.json) with `npm run sync:core -- ../DN7-Core`. The script checks the terminal release candidate commit and its ancestry to Transfer V1 `12da7398`. The [65 file fixtures](tests/fixtures/transfer-v1.json) preserve the original request, grant, status and directory JSON used by the Web App.

The same command checks ancestry through Core `00cd1a50` and refreshes the [94 SSH host key fixtures](tests/fixtures/host-keys-v1.json). [Tests](tests/host-keys.test.mjs) read the original entities in both review and decision roles.

## File task authorization

[Transfer V1](src/core/transfer/control.ts) uses independent file permissions. A task requires matching device and identity revisions, a permitted operation and an independently configured HTTPS origin on a separate host. The login-scoped controller issues one request with CSRF and an idempotency key. Losing the response permits a same-key status lookup. Cancellation can only target the verified task ID. An uncertain commit permits read-only checks.

The [wire tests](tests/transfer-wire.test.mjs) cover UTF-8 path bounds, canonical origins, exact byte counters and monotone reports. The [control tests](tests/transfer-control.test.mjs) exercise loss, revocation and login changes. The native page cannot start file tasks. It still needs verified private storage, strict redirect and credential isolation, and real-device acceptance.

The portable [task owner](src/core/transfer/task.ts) supports a single directory listing, download or create-only upload per intent. The [streaming port](src/core/transfer/data.ts) reads at most 64 KiB at a time. It checks exact length and EOF, withholds the final upload block until the selected source ends, and publishes a staged download only after Server confirms delivery. Upload progress counts confirmed bytes. A lost PUT response triggers a status check. When the result stays ambiguous, retain the task ID and avoid repeating the write. Local conflicts, unresolved publication and incomplete cleanup are separate outcomes.

## Native bundle

`npm run build` writes the native sources to `dist/` in disconnected mode. This remains the default even if a local configuration exists. [Page tests](tests/page.test.mjs) use injected render and transport callbacks. They verify completion-based flow control, shutdown, stale callbacks, revocation and account isolation without opening a platform runtime.

For an isolated integration build only, put reviewed **public endpoints** in an ignored `config.local.json` following [the example](config.example.json), then run `npm run build:configured`. The [validator](scripts/destinations.mjs) accepts a single HTTPS origin and up to 16 exact WSS destinations on separate hosts. Keep all passwords, tokens, cookies and keys out of this file and the bundle. A configured build does not establish a login.

The [adapter](src/runtime/native.ts) expects an authenticated account transport, secure randomness and socket callbacks supplied by the host. The account handoff, session isolation, origin checks, redirect behavior, TLS policy and actual platform capabilities still require verification before enabling a real account. No browser session is copied to the phone.

## Local Server check

With a DN7 Server executable supporting Agent devices and personal membership, run the [integration test](scripts/test-server.mjs). It creates its own temporary database and loopback process. A Node port connects the page controller to two disposable accounts and exercises 101 devices, two API pages, six mobile pages, linked identities, personal plans, search, favorites, concurrent host updates, identity edits, lost write responses, background cleanup, account isolation and logout. This check contacts no Relay or live machine.

```sh
npm run test:server -- ../DN7-Server/target/debug/dn7-server
npm run test:enrollment -- ../DN7-Server/target/debug/dn7-server
```

## Local standby check

The [standby test](scripts/test-standby.py) uses the local [Agent fixture](https://github.com/Digital-Network-7/DN7-Agent/tree/main/tools/local/lab) on Linux or macOS with Python 3. Build the Server and Relay binaries plus the Agent tool and its provisioning example with `cargo build --locked -p dn7-agent-local --bins --examples` in DN7-Agent. Leave loopback ports 18444, 18446, 17446 and 19092 free. The verified combination uses Server `8b4ef86`, Relay `3204e98` and Agent `ab2e3e0`.

```sh
npm run test:standby -- ../DN7-Agent/tools/local/lab \
  ../DN7-Server/target/debug/dn7-server ../DN7-Relay/target/debug/dn7-relay \
  ../DN7-Agent/target/debug/dn7-agent-local ../DN7-Agent/target/debug/examples/provision
```

Append `--networks` and reserve loopback port 18448 to test a request from the mobile page, receipt by an independent Relay process and explicit withdrawal.

The harness uses two throwaway accounts, a temporary database and separate local certificates. It checks the page while a device is offline, online without a Relay and ready on standby. Another account cannot see the device. Revoking it removes the row. The test passes the disposable session over a private pipe into a Node-only HTTP adapter. No account material enters the app bundle.

## Local terminal check

An optional [Node integration test](scripts/test-terminal.mjs) connects the page controller to the real [Relay laboratory](https://github.com/Digital-Network-7/DN7-Relay/tree/main/tools/lab). Use a local Server with Agent and personal snippet support and the Relay binaries built with the lab tools. Run as an unprivileged user on Linux or macOS with Python 3 and OpenSSH server installed. The laboratory needs the loopback ports 18700, 17443, 18443, 19090 and 19443 free.

```sh
npm run test:terminal -- ../DN7-Relay/tools/lab/integrated.py ../DN7-Server/target/debug/dn7-server ../DN7-Relay/target/debug
```

The [test adapter](scripts/terminal-fixture.mjs) starts a fresh laboratory, uses its temporary account and verifies both its private trust root and exact Relay certificate. Only loopback destinations are accepted. The OpenSSH daemon runs a fixed test program. The launcher removes the private test directory on exit.

Four real sessions cover a 42 × 22 PTY, a saved snippet with zero bytes sent before an explicit submit, split Unicode, Ctrl+C, 1 MiB of output, exit code 7, loss of one issuance response, a single ticket replacement, owner revocation, background release and logout during an active session. The Node adapter simulates screen completion and the lost HTTP response. WeChat and its device APIs remain untested.

## Local SFTP check

Run the [file test](scripts/test-files.mjs) with the terminal laboratory above and an installed OpenSSH `sftp-server`. Leave additional loopback ports 17445, 18445 and 19091 free. The verified combination uses Server `8b4ef86` and Relay `3204e98`, built with the Relay lab binaries from the same revision.

```sh
npm run test:files -- ../DN7-Relay/tools/lab/integrated.py ../DN7-Server/target/debug/dn7-server ../DN7-Relay/target/debug
```

The [Node-only adapter](scripts/file-fixture.mjs) checks the dedicated TLS trust root and exact leaf certificate. The suite covers a UTF-8 directory and file, empty files, a 1 MiB + 17 byte round trip, remote and local name conflicts, owner cancellation and logout. It simulates loss of a real PUT reply and truncation after a real download. All local staging occurs in a disposable directory. This check exercises the portable task owner with real Server, Relay and OpenSSH processes. Platform file pickers and storage remain unverified.

## Local SSH host key check

Use the same loopback setup as the SFTP check with Server `8b4ef86` and Relay `3204e98`. The [Node driver](scripts/test-host-keys.mjs) starts the laboratory with `--host-keys --files --metered`. It gets the independent expected fingerprint from the disposable fixture. The page receives its proposal only from Server.

```sh
npm run test:host-keys -- ../DN7-Relay/tools/lab/integrated.py ../DN7-Server/target/debug/dn7-server ../DN7-Relay/target/debug
```

Both roles begin without access. The driver drops the first successful PUT reply and requests a fresh read. It then lists a directory over SFTP, opens the fixed PTY, withdraws trust during the session, checks reconfirmation and final withdrawal, and verifies cleanup after logout. Four decisions produce only one separately requested ticket for each role. The page runs through injected Node interfaces. WeChat and physical devices remain untested.

## Remaining scope

The page and transport still need a verified platform sign-in and real-device acceptance. Editing saved snippets on the phone, full terminal emulation, a native SFTP browser and file editing remain planned.

## Related projects

[DN7 Web App](https://github.com/Digital-Network-7/DN7-WebApp) · [DN7 Server](https://github.com/Digital-Network-7/DN7-Server) · [DN7 Relay](https://github.com/Digital-Network-7/DN7-Relay)

[All DN7 projects](https://github.com/Digital-Network-7) · [Questions and suggestions](https://github.com/Digital-Network-7/DN7-MiniApp/issues)
