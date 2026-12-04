# /// script
# requires-python = ">=3.12"
# dependencies = ["floo-sandbox==0.2.0"]
# ///
"""Pair a temporary floo sandbox as a Cyrus device for up to one hour."""

import getpass
import sys

import floo_sandbox as floo
from floo_sandbox.stream_type import StreamType


def worker_image():
    return (
        floo.Image.from_registry("node:24-bookworm-slim")
        .apt_install("ca-certificates", "git", "gh", "util-linux")
        .run_commands(
            "npm install --global --allow-scripts=cloudflared cyrus-ai@0.2.86",
            "cyrus --version && git --version && gh --version",
            'runuser -u node -- "$(npm root -g)/cyrus-ai/node_modules/.bin/cloudflared" --version',
        )
    )


def run_worker(sandbox, pairing_code):
    # Read the one-use code on stdin so it stays out of the floo exec request's argv.
    process = sandbox.exec(
        "runuser", "-u", "node", "--", "sh", "-c",
        'IFS= read -r code && exec cyrus auth "$code"',
        workdir="/home/node",
        stdout=StreamType.STDOUT,
        stderr=StreamType.STDOUT,
    )
    process.stdin.write(pairing_code + "\n")
    process.stdin.write_eof()
    process.stdin.drain()
    return process.wait()


def main():
    if not sys.stdin.isatty():
        sys.exit("Run this example in a terminal to enter the Cyrus pairing code.")
    app = floo.App.lookup("cyrus-device-example", create_if_missing=True)
    sandbox = floo.Sandbox.create(app=app, image=worker_image(), timeout=3600, cpu=2, memory=2048)
    try:
        print(f"Sandbox {sandbox.object_id} created. Generate a device code in Cyrus Hosted.")
        code = getpass.getpass("Cyrus device code: ").strip()
        if not code:
            sys.exit("A Cyrus device code is required.")
        return run_worker(sandbox, code)
    finally:
        sandbox.terminate(wait=True)


if __name__ == "__main__":
    sys.exit(main())
