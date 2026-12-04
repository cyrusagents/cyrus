# Run a Cyrus device on floo

This example pairs a temporary [floo sandbox](https://getfloo.com/sandboxes) with Cyrus Hosted. Use it with one test repository. The worker receives events over the existing Cyrus device tunnel and runs Git, repository setup scripts and the agent in the same Linux environment.

1. Set `FLOO_API_KEY` in your local terminal. For a personal key, also set `FLOO_ORG_ID`. The org pays for the sandbox while it runs.
2. From the repository root, run `uv run examples/floo/worker.py`. The example installs the Python SDK and requests 2 vCPUs and 2 GiB for up to one hour.
3. When prompted, generate a fresh pairing code in **Devices** in Cyrus Hosted and enter it in your terminal. Follow the [device setup guide](../../docs/member-devices.md) to configure the model and repository access. For pull requests, verify the [Git and GitHub setup](../../docs/GIT_GITHUB.md) for the device.
4. Assign a test issue to the device's configured agent in Linear. Look for activity in Linear, then review the resulting change in GitHub.

To check GitHub authentication on the worker, copy the printed sandbox ID, then run this in a second terminal with the same floo credentials:

```sh
printf 'Sandbox ID: '
read -r CYRUS_SANDBOX_ID
export CYRUS_SANDBOX_ID
uv run --python 3.12 --with floo-sandbox==0.2.0 python - <<'PYTHON'
import os
import floo_sandbox as floo
from floo_sandbox.stream_type import StreamType

sandbox = floo.Sandbox.from_id(os.environ["CYRUS_SANDBOX_ID"])
check = sandbox.exec("runuser", "-u", "node", "--", "gh", "auth", "status",
                     stdout=StreamType.STDOUT, stderr=StreamType.STDOUT)
raise SystemExit(check.wait())
PYTHON
```

Keep the terminal running the worker open during the run. Ctrl+C ends the sandbox. Termination or expiry discards its local state, including worktrees, unpushed commits and the paired device credentials. Push any work you need first. Revoke the test device in Cyrus Hosted before pairing a replacement.
