# F1 Test Drive: CYPACK-1667 Antigravity runner (`agy acp`)

**Date:** 2026-12-01
**Branch:** `cypack-1667-agy-acp` (PR #1639)
**Agent:** the official, unmodified Antigravity CLI `agy` 1.5.21 (`/Users/agentops/.local/bin/agy`), signed in natively by the account owner. Cyrus never handled credentials and never called ACP `authenticate`.
**Data:** synthetic issues in a scaffolded `init-test-repo` at `/tmp/f1-agy-acp`. No proprietary source.

```bash
CYRUS_PORT=3670 CYRUS_REPO_PATH=/tmp/f1-agy-acp \
ANTIGRAVITY_AGY_PATH=/Users/agentops/.local/bin/agy bun run server.ts
```

## Scenario 1: follow-up after the turn ended (resume path)

- Issue `DEF-1` was labelled `antigravity` ("Count slowly from 1 to 80, … no tools").
  - The runner logged `agy 1.5.21: follow-ups steer the running turn`.
  - The timeline showed `Using model: antigravity/gemini-4-neon`, then the response.
- A comment ("…reply with exactly F1_STEERED.") arrived 1 s after that turn had ended.
  - EdgeWorker took the resume path: `[resumeAgentSession] needsNewSession=false, resumeSessionId=71ceba88-2b0e-47e0-a764-92debf84d0ee`.
  - A new `agy acp` process resumed the same ACP session. Response: `F1_STEERED`.

## Scenario 2: follow-up while agy is responding (steering through EdgeWorker)

- Issue `DEF-2` was labelled `antigravity` ("Write a very long, detailed 2000-word story … no tools"). The turn started at 23:26:30Z.
- At 23:27:39Z, while agy was still streaming the story, the comment "Change of plan: stop the story and reply with exactly F1_STEERED_MIDTURN." was sent with `f1 prompt-session`.
  - The server log read `Adding prompt to existing stream for session-2 (prompted webhook (existing session))`.
  - Immediately after: `[AntigravityRunner] Accepted input #2 during an active turn (steers it)`. Cyrus's streamed-input API (`addStreamMessage`) delivered it as a second `session/prompt` on the same agy session, without `session/cancel`.
  - The timeline read `prompt`, then the thought "I've queued up your message as guidance".
- At 23:27:56Z there was **one** response (26,464 chars). It was the story agy was already writing, ending with `F1_STEERED_MIDTURN`.
  - agy 1.5.21 took the steer into the running turn. It finished the generation in progress before following it, so the steer applies at the agent's next step boundary, not mid-token.

## Runner-level evidence (same agy 1.5.21, signed in)

`packages/antigravity-runner/test/agy-acp.live.test.ts` passed 4/4:

- **Handshake:**
  - protocol 1, `agentInfo` `Antigravity ACP Server` `1.5.21`;
  - capabilities `loadSession`, plus `sessionCapabilities` `resume`, `close`, `load`, `list` and `additionalDirectories`;
  - `_meta.antigravity.systemPrompt.append`;
  - `session/new` returned model `gemini-4-neon`, `thought_level` `high`, mode `default`.
- **Follow-up through the runner:**
  - prompt #1 at +0 ms, steer #2 at +8 ms;
  - agy answered the superseded prompt #1 with `end_turn` at +10 ms, and the steer at +2751 ms;
  - one result, `BETA`; #1 recorded as superseded, #2 as `steer` / `accepted`.
- **Raw probe:** a concurrent `session/prompt` was accepted while the first was streaming. The first resolved first, and output continued, then included `STEERED`.
- **Resume and cancel:** a new process resumed the same session (`ZEBRA-42` recalled). `session/cancel` ended a running turn with `cancelled` in 185 ms.

Permission probe (`allowedTools: Read, Bash(echo:*)`, `disallowedTools: Bash(rm:*)`):
- `execute` `echo LIVE_PERMISSION_OK` → `allow`.
- `execute` `rm -f note.txt` → `deny`; `note.txt` survived.
- `read` of `/private/tmp/…/outside/secret.txt` → agy asked, Cyrus answered `deny`, and the secret never appeared in the stream.
- After a denial, agy ends the turn without a reply. Cyrus's result states the denial.

## Notes

- Unauthenticated handshake (earlier the same day): `session/new` returned `-32000 Authentication required` (agy log: "You are not logged into Antigravity … Silent sign-in failed"). Cyrus posted the native sign-in hint.
- No merge or deploy. No billing or account changes.
