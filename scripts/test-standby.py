"""Check the Node page against disposable loopback components. No platform SDK."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("agent_lab", "server", "relay", "agent", "provision"):
        parser.add_argument(name, type=lambda value: Path(value).resolve(strict=True))
    parser.add_argument("--networks", action="store_true")
    args = parser.parse_args()
    # Use the matching, reviewed Agent fixture rather than reimplementing the
    # owner challenge or creating a second test enrollment mechanism.
    sys.path.insert(0, str(args.agent_lab))
    from e2e import (
        LOOPBACK, ORIGIN, Owner, check, pair, process, unused_port, wait_http,
    )
    from routes import eventually, notice, routed

    for fixed in (18444, 18446, 17446, 19092):
        unused_port(fixed)
    if args.networks:
        unused_port(18448)
    port = unused_port()

    def inspect(owner, expect):
        # Send the short-lived loopback cookie to an isolated Node test adapter
        # over its private stdin, never in arguments, files or process output.
        stdin = json.dumps({
            "port": port, "cookie": owner.headers["Cookie"], "expect": expect,
        })
        result = subprocess.run(
            ["node", Path(__file__).with_name("test-standby.mjs")],
            input=stdin.encode("utf-8"), timeout=20, stdout=subprocess.DEVNULL,
        )
        check(result.returncode == 0, "mobile status " + expect)

    with tempfile.TemporaryDirectory(prefix="dn7-mini-standby-") as work:
        fixture = Path(work) / "material"
        subprocess.run(
            [args.provision, fixture, "--routes", *(["--networks"] if args.networks else [])], check=True,
            stdout=subprocess.DEVNULL, timeout=10,
        )
        state = Path(work) / "database"
        state.mkdir(mode=0o700)
        server = [
            args.server, "--data-dir", state, "--listen", f"{LOOPBACK}:{port}",
            "--origin", ORIGIN, "--agent-dir", fixture / "server",
            "--routes-dir", fixture / "server-routes",
        ]
        device = fixture / "agent"
        with process(server) as authority:
            wait_http(authority, port)
            owner, other = Owner(port), Owner(port)
            binding = pair(args.agent, device, owner, other)
            inspect(owner, "offline")
            with process([args.agent, "run", device, "--routes"], notices=True) as active:
                notice(active, {"Registered.", "Standby unavailable."})
                inspect(owner, "online")
                with process([args.relay, "--local-routes", fixture / "relay-routes"]) as relay:
                    eventually(
                        (authority, active, relay), lambda: routed(owner, binding, True),
                        "confirmed standby lease", 45,
                    )
                    inspect(owner, "ready")
                    inspect(other, "empty")
                    if args.networks:
                        with process([args.relay, "--local-networks", fixture / "relay-network"]) as receiver:
                            inspect(owner, "networks")
                            check(receiver.poll() is None, "network receiver")
                            print("Mobile network request, notice receipt and withdrawal passed.")
                    owner.operation("revoke", "agent.revoke", binding, "agent.revoke_confirmed")
                    check(active.wait(timeout=10) != 0, "revocation")
                    inspect(owner, "empty")
    print("Real loopback page passed. Offline, online, standby, isolation and revocation.")


if __name__ == "__main__":
    main()
