"""Protocol-level fake of cyrus_antigravity_bridge.py for runner tests.

Behaviour is selected with FAKE_BRIDGE_MODE:
  normal  - each prompt runs one turn with a tool call and a reply
  slow    - each prompt waits for a cancel before completing (cancelled)
  fatal   - emits a missing_credentials fatal error and exits
  crash   - exits with status 3 without an exit event
  hang    - like normal, but never exits after a graceful end (shutdown hang)
Every received message is appended to FAKE_BRIDGE_LOG as JSON.
"""

import json
import os
import sys

MODE = os.environ.get("FAKE_BRIDGE_MODE", "normal")
LOG = os.environ.get("FAKE_BRIDGE_LOG")


def emit(message):
  sys.stdout.write(json.dumps(message) + "\n")
  sys.stdout.flush()


def log(message):
  if LOG:
    with open(LOG, "a", encoding="utf-8") as f:
      f.write(json.dumps(message) + "\n")


def read():
  line = sys.stdin.readline()
  if not line:
    return {"type": "end", "force": True, "eof": True}
  message = json.loads(line)
  log(message)
  return message


start = read()
if MODE == "crash":
  sys.stderr.write("Traceback: simulated harness crash\n")
  sys.exit(3)
if MODE == "fatal":
  emit({
      "type": "error",
      "code": "missing_credentials",
      "message": "The Antigravity runner (provider gemini-api) needs a Gemini API key.",
      "fatal": True,
  })
  emit({"type": "exit"})
  sys.exit(2)

config = start["config"]
emit({
    "type": "ready",
    "conversationId": config["conversationId"],
    "resumed": config["resume"],
    "sdkVersion": "0.0.0-fake",
    "provider": config["provider"],
    "model": config.get("model"),
    "enabledTools": config["enabledTools"],
    "mcpServers": [s["name"] for s in config["mcpServers"]],
    "approvalMode": config.get("approvalMode"),
    "autoAssessment": config.get("autoAssessment"),
    "sandbox": None,
})

turn = 0
pending = []
ending = False
while True:
  if not pending:
    if ending:
      break
    emit({"type": "idle"})
    message = read()
  else:
    message = {"type": "prompt", "text": pending.pop(0), "queued": True}

  kind = message["type"]
  if kind == "end":
    ending = True
    if MODE == "hang" and not message.get("force"):
      import time
      while True:
        time.sleep(1)
    if message.get("force"):
      break
    continue
  if kind == "cancel":
    continue
  if kind != "prompt":
    continue

  turn += 1
  call_id = f"{config['conversationId']}:{turn}"
  emit({
      "type": "tool_call",
      "id": call_id,
      "name": "view_file",
      "args": {"file_path": os.path.join(os.getcwd(), "note.txt")},
      "path": os.path.join(os.getcwd(), "note.txt"),
  })
  if MODE == "slow":
    while True:
      control = read()
      if control["type"] == "cancel":
        break
      if control["type"] == "end" and control.get("force"):
        emit({"type": "tool_result", "id": call_id, "name": "view_file", "error": "Tool call was cancelled"})
        emit({"type": "turn_complete", "cancelled": True, "failed": False})
        emit({"type": "exit"})
        sys.exit(0)
      if control["type"] == "prompt":
        pending.append(control["text"])
    emit({"type": "tool_result", "id": call_id, "name": "view_file", "error": "Tool call was cancelled"})
    emit({"type": "turn_complete", "cancelled": True, "failed": False})
    continue

  emit({"type": "tool_result", "id": call_id, "name": "view_file", "result": "synthetic hello"})
  emit({"type": "step_error", "message": 'Denied by policy "deny_all".'})
  emit({"type": "assistant_text", "text": f"echo: {message['text']}", "final": True})
  emit({
      "type": "turn_complete",
      "cancelled": False,
      "failed": False,
      "text": f"echo: {message['text']}",
      "stopReason": "UNSPECIFIED",
      "usage": {"inputTokens": 10, "outputTokens": 5},
  })

emit({"type": "exit"})
sys.exit(0)
