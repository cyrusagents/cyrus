# F1 Test Drive — CYPACK-1667 Antigravity runner

**Date:** 2026-11-28
**Branch:** `cypack-1667`
**Scope:** the opt-in `antigravity` runner, which uses the official `google-antigravity` Python SDK 0.1.24 and its bundled `localharness` runtime. The drive covers label-based runner selection, activity rendering, session continuity (resume) and stop/cancellation. `[agent=antigravity]`, `antigravity/<model>` labels and the Gemini-model handling are covered by `RunnerSelectionService` unit tests, not by this drive.

## Environment (no cost, synthetic data)

- F1 server on port 3667, synthetic `init-test-repo` scaffold at `/tmp/f1-agy-drive`.
- `ANTIGRAVITY_PYTHON=/tmp/cyrus-agy/venv/bin/python`: a disposable venv with `google-antigravity==0.1.24` from PyPI. This is the same package the coordinator installed under `~/.local/share/cyrus-antigravity-smoke`.
- `ANTIGRAVITY_BASE_URL=http://127.0.0.1:11434/v1` (local Ollama), `ANTIGRAVITY_MODEL=qwen3:8b`, `ANTIGRAVITY_LIGHTWEIGHT=1`.
- No Gemini API key, Vertex project or consumer Antigravity login was present or used. All inference ran locally.

```bash
CYRUS_PORT=3667 CYRUS_REPO_PATH=/tmp/f1-agy-drive \
ANTIGRAVITY_PYTHON=/tmp/cyrus-agy/venv/bin/python \
ANTIGRAVITY_BASE_URL=http://127.0.0.1:11434/v1 ANTIGRAVITY_MODEL=qwen3:8b ANTIGRAVITY_LIGHTWEIGHT=1 \
bun run server.ts
```

## Scenario 1 — label selection, activities, response

```bash
./f1 create-issue --title "Summarize the rate limiter TODOs" --labels antigravity \
  --description "Read README.md in the repository and reply with a short bullet list of the TODO items it mentions. Do not modify any files."
./f1 start-session --issue-id issue-1
./f1 prompt-session --session-id session-1 --message "https://github.com/f1-test/test-repo"   # repository elicitation
```

Assertions (passed):
- The EdgeWorker logged `Label-based runner selection for new session: antigravity (session session-1)`.
- The runner logged the Claude-only entries it refused to map, rather than granting them: `Tool entries without an Antigravity equivalent (not granted): RemoteTrigger, DesignSync, Workflow, Report…`.
- Timeline: `thought Using model: antigravity/qwen3:8b`, then `action Read README.md` (a real `view_file` call through the harness), then `response Here is a summary of the TODO items…`.

## Scenario 2 — session continuity

```bash
./f1 prompt-session --session-id session-1 \
  --message "Without reading any files again: which TODO item did you list first in your previous answer? Reply with just that item."
```

Assertions (passed):
- `[resumeAgentSession] needsNewSession=false, resumeSessionId=e2f26519-b431-4689-a3f3-a7e4cad532f5`.
- That ID is the Antigravity conversation persisted at `<cyrusHome>/antigravity/conversations/e2f26519-b431-4689-a3f3-a7e4cad532f5.db`. State is kept under the Cyrus home, not `~/.gemini`.
- The resumed turn made no tool call and answered from the earlier turn: `The first TODO item listed was: **Sliding Window Algorithm…**`.

## Scenario 3 — stop / cancellation

```bash
./f1 create-issue --title "Write a long essay" --labels antigravity \
  --description "[repo=f1-test/primary-repo] Write a very long essay (at least 4000 words) on the history of rate limiting. Do not use tools."
./f1 start-session --issue-id issue-2
# wait for the harness to be generating
./f1 stop-session --session-id session-2
```

Assertions (passed):
- The harness process (`google/antigravity/bin/localharness`) was running during generation and was gone within 1 s of `stop-session`.
- The timeline ended with the standard stop response (`I've stopped working on Write a long essay.`).
- The server log had no `[ERROR]` lines, unhandled rejections, or `exited unexpectedly` messages, and no bridge or harness process was left behind.

## Related non-F1 evidence (same branch)

- `packages/antigravity-runner/test/antigravity-sdk.live.test.ts` against the real SDK and harness with local `qwen3:8b`: 6/6 passed. Covered:
  - `echo CYRUS_SMOKE_OK` was allowed, and its real output came back as the tool result.
  - `rm -rf note.txt` was denied by `cyrus-deny:Bash(rm:*)`, and the file still existed afterwards.
  - Reading a file outside the workspace was denied by `deny_all`, and its contents never reached the transcript.
  - Resume from a new process recalled `ZEBRA-42`.
  - `interrupt()` cancelled a generating turn in 79 ms.
  - A missing `GEMINI_API_KEY` produced an actionable `missing_credentials` result.
  - An unreachable endpoint failed fast with `Could not reach the model server…`.
- The fake-bridge unit/protocol tests and the edge-worker activity-mapping test need only `python3`.

## Findings fixed during the drive

1. The bridge's stdin reader task could be garbage-collected (`Task was destroyed but it is pending`). Sessions then hung after their last turn and ignored SIGTERM. Fixed by holding strong task references, routing signals through the inbox, and adding a runner-side SIGTERM/SIGKILL watchdog after a normal end.
2. `run_command` results (`RunCommandResult`) broke result rendering, so command output was dropped. Fixed by rendering SDK result models and buffering results that arrive before their `tool_call`.
3. An unreachable local endpoint made the harness retry indefinitely. Fixed with a 5 s `/models` preflight for `openai-compatible` providers.
