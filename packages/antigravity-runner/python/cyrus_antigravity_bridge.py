#!/usr/bin/env python3
"""Cyrus <-> Google Antigravity SDK bridge.

Runs one Antigravity conversation through the official ``google-antigravity``
Python SDK and speaks newline-delimited JSON with the Cyrus runner on stdio.

Protocol (version 1)
--------------------
stdin (runner -> bridge), one JSON object per line:
  {"type": "start", "protocol": 1, "config": {...}}   first line only
  {"type": "prompt", "text": "..."}                    queue a user turn
  {"type": "cancel"}                                    cancel the active turn
  {"type": "end", "force": false}                       exit once idle
                                                        (force: cancel + exit)

stdout (bridge -> runner):
  {"type": "ready", ...}            harness started; conversation is live
  {"type": "tool_call", ...}        a tool call was dispatched
  {"type": "tool_result", ...}      a tool call finished
  {"type": "assistant_text", ...}   a completed model message
  {"type": "step_error", ...}       a non-fatal step error (e.g. policy denial)
  {"type": "turn_complete", ...}    a turn finished (or was cancelled)
  {"type": "idle"}                  no queued prompts; waiting for prompt/end
  {"type": "error", "code", ...}    fatal or turn-level error with a code
  {"type": "exit"}                  bridge is about to exit

The bridge never reads consumer Antigravity logins: it authenticates only with
a Gemini API key, Vertex AI credentials, or an OpenAI-compatible local endpoint.
Tool permissions are enforced with SDK policies built from Cyrus's allow/deny
lists (deny-by-default).
"""


import asyncio
import json
import logging
import os
import re
import signal
import sys
from collections import deque
from typing import Any

PROTOCOL_VERSION = 1
MAX_RESULT_CHARS = 20_000
MIN_PYTHON = (3, 10)

# Keep stdout exclusively for protocol messages. Anything else (SDK logging,
# child-process output) is redirected to stderr.
_protocol_out = os.fdopen(os.dup(sys.stdout.fileno()), "w", buffering=1)
os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
logging.basicConfig(
    stream=sys.stderr,
    level=os.environ.get("CYRUS_ANTIGRAVITY_LOG_LEVEL", "WARNING").upper(),
)


def emit(message: dict[str, Any]) -> None:
  _protocol_out.write(json.dumps(message, default=str) + "\n")
  _protocol_out.flush()


class BridgeError(Exception):
  """An actionable error reported to Cyrus with a stable code."""

  def __init__(self, code: str, message: str):
    super().__init__(message)
    self.code = code
    self.message = message


def classify_provider_error(text: str) -> str:
  lowered = text.lower()
  if any(
      marker in lowered
      for marker in (
          "api key not valid",
          "api_key_invalid",
          "permission_denied",
          "unauthenticated",
          "401",
          "403",
          "invalid api key",
          "could not automatically determine credentials",
          "default credentials",
      )
  ):
    return "auth_failed"
  if any(
      marker in lowered
      for marker in ("resource_exhausted", "429", "quota", "rate limit")
  ):
    return "quota_exhausted"
  if any(
      marker in lowered
      for marker in (
          "connection refused",
          "connecterror",
          "failed to connect",
          "name or service not known",
          "nodename nor servname",
          "timed out",
          "unavailable",
          "503",
      )
  ):
    return "provider_unavailable"
  if "not found" in lowered and "model" in lowered:
    return "model_not_found"
  return "execution_error"


# ---------------------------------------------------------------------------
# SDK loading
# ---------------------------------------------------------------------------


def load_sdk():
  if sys.version_info < MIN_PYTHON:
    raise BridgeError(
        "python_unsupported",
        "The Antigravity runner needs Python 3.10 or newer, but"
        f" {sys.executable} is Python {sys.version.split()[0]}. Set"
        " antigravity.pythonPath in config.json to a newer interpreter.",
    )
  try:
    import google.antigravity as ag  # pylint: disable=import-outside-toplevel
    from google.antigravity import hooks as ag_hooks  # pylint: disable=import-outside-toplevel
    from google.antigravity import types as ag_types  # pylint: disable=import-outside-toplevel
    from google.antigravity.hooks import policy as ag_policy  # pylint: disable=import-outside-toplevel
  except ImportError as e:
    raise BridgeError(
        "sdk_not_installed",
        "The official Google Antigravity Python SDK is not installed for"
        f" {sys.executable} ({e}). Install it with: {sys.executable} -m pip"
        " install google-antigravity",
    ) from e
  return ag, ag_hooks, ag_types, ag_policy


def sdk_version() -> str | None:
  try:
    from importlib import metadata  # pylint: disable=import-outside-toplevel

    return metadata.version("google-antigravity")
  except Exception:  # pylint: disable=broad-exception-caught
    return None


# ---------------------------------------------------------------------------
# Policy translation (rules are pre-computed by the TypeScript runner)
# ---------------------------------------------------------------------------

_SHELL_SPLIT = re.compile(r"\s*(?:&&|\|\||;|\||\n)\s*")
_UNSAFE_SUBSTITUTION = re.compile(r"`|\$\(|<\(|>\(")
_ENV_ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=\S*\s+")


def extract_command(args: dict[str, Any]) -> str:
  for key in ("CommandLine", "command_line", "command", "cmd"):
    value = args.get(key)
    if isinstance(value, str):
      return value
  return ""


def command_segments(command: str) -> list[str]:
  segments = []
  for raw in _SHELL_SPLIT.split(command.strip()):
    segment = raw.strip()
    while True:
      stripped = _ENV_ASSIGNMENT.sub("", segment, count=1)
      if stripped == segment:
        break
      segment = stripped
    if segment:
      segments.append(segment)
  return segments


def segment_matches(segment: str, pattern: dict[str, Any]) -> bool:
  value = pattern["value"]
  kind = pattern["kind"]
  if kind == "exact":
    return segment == value
  if kind == "prefix_word":
    return segment == value or segment.startswith(value + " ")
  if kind == "glob":
    regex = ".*".join(re.escape(part) for part in value.split("*"))
    return re.fullmatch(regex, segment, flags=re.DOTALL) is not None
  return False


def path_from_call(call: Any) -> str | None:
  if getattr(call, "canonical_path", None):
    return call.canonical_path
  for key in (
      "file_path",
      "path",
      "AbsolutePath",
      "TargetFile",
      "directory_path",
      "DirectoryPath",
      "SearchPath",
  ):
    value = call.args.get(key) if isinstance(call.args, dict) else None
    if isinstance(value, str) and value:
      return value
  return None


def is_within(path: str, prefixes: list[str]) -> bool:
  resolved = os.path.realpath(os.path.expanduser(path))
  for prefix in prefixes:
    root = os.path.realpath(os.path.expanduser(prefix))
    if resolved == root or resolved.startswith(root.rstrip(os.sep) + os.sep):
      return True
  return False


def build_predicate(rule: dict[str, Any], ag_types):
  path_prefixes = rule.get("pathPrefixes")
  command_patterns = rule.get("commandPatterns")
  url_domains = rule.get("urlDomains")
  is_deny = rule["decision"] == "deny"

  if path_prefixes is not None:

    def path_predicate(call: ag_types.ToolCall) -> bool:
      path = path_from_call(call)
      if not path:
        # Allow rules never match a path-less call; deny rules do not either
        # (the deny-all base still rejects anything not explicitly allowed).
        return False
      return is_within(path, path_prefixes)

    return path_predicate

  if command_patterns is not None:

    def command_predicate(call: ag_types.ToolCall) -> bool:
      command = extract_command(call.args)
      segments = command_segments(command)
      if not segments:
        return False
      if is_deny:
        return any(
            segment_matches(s, p) for s in segments for p in command_patterns
        )
      if _UNSAFE_SUBSTITUTION.search(command):
        return False
      return all(
          any(segment_matches(s, p) for p in command_patterns)
          for s in segments
      )

    return command_predicate

  if url_domains is not None:
    from urllib.parse import urlparse  # pylint: disable=import-outside-toplevel

    def url_predicate(call: ag_types.ToolCall) -> bool:
      url = next(
          (
              v
              for k, v in call.args.items()
              if k.lower() in ("url", "uri") and isinstance(v, str)
          ),
          "",
      )
      host = (urlparse(url).hostname or "").lower()
      return any(host == d or host.endswith("." + d) for d in url_domains)

    return url_predicate

  return None


def build_policies(
    rules: list[dict[str, Any]],
    ag_types,
    ag_policy,
    approval_mode: str = "allowlist",
    workspaces: list[str] | None = None,
):
  """Materialise Cyrus rules as SDK policies (deny-by-default).

  In ``auto`` approval mode the SDK's native ``policy.auto()`` assessor is
  added. SDK evaluation order (google-antigravity 0.1.24): specific tool rules
  (Cyrus denies, path-scoped file allows, MCP allows) first, then the auto
  assessor for execution/network tools, then the ``deny_all`` wildcard for
  anything unassessed. No ask_user handler is set, so a call the assessor
  flags -- or cannot assess -- is denied: there is no one to confirm it.
  """
  policies = [ag_policy.deny_all()]
  if approval_mode == "auto":
    policies.append(ag_policy.auto(name="cyrus-auto"))
    policies.extend(ag_policy.workspace_only(workspaces or []))
  for rule in rules:
    predicate = build_predicate(rule, ag_types)
    name = rule.get("name") or f"cyrus:{rule['decision']}:{rule['tool']}"
    if rule["decision"] == "allow":
      policies.append(ag_policy.allow(rule["tool"], when=predicate, name=name))
    else:
      policies.append(
          ag_policy.deny(
              rule["tool"],
              when=predicate,
              name=name,
              reason=rule.get("reason")
              or f"Blocked by Cyrus tool policy ({name}).",
          )
      )
  return policies


def build_mcp_servers(servers: list[dict[str, Any]], ag_types):
  built = []
  for server in servers:
    if server.get("type") == "http":
      built.append(
          ag_types.McpStreamableHttpServer(
              name=server["name"],
              url=server["url"],
              headers=server.get("headers") or {},
          )
      )
    else:
      built.append(
          ag_types.McpStdioServer(
              name=server["name"],
              command=server["command"],
              args=server.get("args") or [],
              env=server.get("env") or {},
          )
      )
  return built


# ---------------------------------------------------------------------------
# Agent configuration
# ---------------------------------------------------------------------------


def preflight_openai_compatible(base_url: str, timeout: float = 5.0) -> None:
  """Fail fast when a local model server is not reachable.

  The harness retries an unreachable endpoint for a long time, which would
  leave the Cyrus session hanging. Only connection-level failures are fatal;
  any HTTP response (even 401/404) means the server is up.
  """
  import urllib.error  # pylint: disable=import-outside-toplevel
  import urllib.request  # pylint: disable=import-outside-toplevel

  url = base_url.rstrip("/") + "/models"
  try:
    with urllib.request.urlopen(url, timeout=timeout):  # noqa: S310
      return
  except urllib.error.HTTPError:
    return
  except Exception as e:  # pylint: disable=broad-exception-caught
    raise BridgeError(
        "provider_unavailable",
        f"Could not reach the model server at {base_url} ({e}).",
    ) from e


def build_agent_config(cfg: dict[str, Any], ag, ag_hooks, ag_types, ag_policy, post_hook):
  enabled = []
  for name in cfg.get("enabledTools") or []:
    try:
      enabled.append(ag_types.BuiltinTools(name))
    except ValueError:
      logging.warning("Ignoring unknown Antigravity builtin tool %r", name)
  if ag_types.BuiltinTools.FINISH not in enabled:
    enabled.append(ag_types.BuiltinTools.FINISH)

  run_command_config = ag_types.RunCommandConfig(
      enable_sandbox=bool(cfg.get("commandSandbox", False)),
      timeout_seconds=cfg.get("commandTimeoutSeconds") or None,
  )
  capabilities = ag_types.CapabilitiesConfig(
      enabled_tools=enabled,
      enable_subagents=False,
      run_command_config=run_command_config,
  )

  mcp_servers = build_mcp_servers(cfg.get("mcpServers") or [], ag_types)
  continuation = (
      ag_types.SessionContinuationMode.RESUME
      if cfg.get("resume")
      else ag_types.SessionContinuationMode.CREATE_ONLY
  )
  for directory in (cfg["saveDir"], cfg["appDataDir"]):
    os.makedirs(directory, exist_ok=True)

  common: dict[str, Any] = {
      "workspaces": cfg["workspaces"],
      "save_dir": cfg["saveDir"],
      "app_data_dir": cfg["appDataDir"],
      "conversation_id": cfg["conversationId"],
      "session_continuation_mode": continuation,
      "capabilities": capabilities,
      "policies": build_policies(
          cfg.get("rules") or [],
          ag_types,
          ag_policy,
          approval_mode="auto" if cfg.get("autoAssessment") else "allowlist",
          workspaces=cfg["workspaces"],
      ),
      "hooks": [post_hook],
      "mcp_servers": mcp_servers,
  }
  if cfg.get("systemInstructions"):
    common["system_instructions"] = cfg["systemInstructions"]

  provider = cfg.get("provider") or "gemini-api"
  model = cfg.get("model") or None

  if provider == "gemini-api":
    api_key = os.environ.get("GEMINI_API_KEY") or os.environ.get(
        "GOOGLE_API_KEY"
    )
    if not api_key:
      raise BridgeError(
          "missing_credentials",
          "The Antigravity runner (provider gemini-api) needs a Gemini API key."
          " Set GEMINI_API_KEY in the Cyrus environment (for example"
          " ~/.cyrus/.env), or configure antigravity.provider as \"vertex\" or"
          " \"openai-compatible\". Consumer Antigravity logins are not used.",
      )
    config = ag.LocalAgentConfig(model=model, api_key=api_key, **common)
  elif provider == "vertex":
    project = cfg.get("vertexProject") or os.environ.get("GOOGLE_CLOUD_PROJECT")
    location = (
        cfg.get("vertexLocation")
        or os.environ.get("GOOGLE_CLOUD_LOCATION")
        or "us-central1"
    )
    vertex_key = os.environ.get("GOOGLE_API_KEY") if not project else None
    if not project and not vertex_key:
      raise BridgeError(
          "missing_credentials",
          "The Antigravity runner (provider vertex) needs a Google Cloud"
          " project. Set antigravity.vertexProject in config.json or"
          " GOOGLE_CLOUD_PROJECT, and provide Application Default Credentials"
          " (gcloud auth application-default login or"
          " GOOGLE_APPLICATION_CREDENTIALS).",
      )
    if project:
      config = ag.LocalAgentConfig(
          model=model, vertex=True, project=project, location=location, **common
      )
    else:
      config = ag.LocalAgentConfig(
          model=model, vertex=True, api_key=vertex_key, **common
      )
  elif provider == "openai-compatible":
    base_url = cfg.get("baseUrl")
    if not base_url or not model:
      raise BridgeError(
          "invalid_config",
          "The Antigravity runner (provider openai-compatible) needs both"
          " antigravity.baseUrl (for example http://127.0.0.1:11434/v1) and a"
          " model (antigravityDefaultModel, a [model=...] tag, or an"
          " antigravity/<model> label).",
      )
    preflight_openai_compatible(base_url)
    config = ag.LocalOpenAIAgentConfig(model=model, base_url=base_url, **common)
  else:
    raise BridgeError(
        "invalid_config",
        f"Unknown antigravity.provider {provider!r}. Use gemini-api, vertex,"
        " or openai-compatible.",
    )

  if cfg.get("lightweight"):
    config = config.lightweight()
  return config


# ---------------------------------------------------------------------------
# Session
# ---------------------------------------------------------------------------


def truncate(text: str, limit: int = MAX_RESULT_CHARS) -> str:
  if len(text) <= limit:
    return text
  return text[:limit] + f"\n\n[truncated {len(text) - limit} characters]"


# Placeholder the harness reports for builtin tools whose output it keeps
# internal (e.g. view_file); not useful as an activity result.
_PLACEHOLDER_RESULTS = {"Tool execution"}


def stringify_result(value: Any) -> str:
  if value is None:
    return ""
  if isinstance(value, str):
    if value in _PLACEHOLDER_RESULTS:
      return ""
    # Some harness tools return a JSON-encoded string; unwrap it for display.
    if value.startswith('"') and value.endswith('"'):
      try:
        decoded = json.loads(value)
        if isinstance(decoded, str):
          return decoded
      except json.JSONDecodeError:
        pass
    return value
  # SDK result models (RunCommandResult, ListDirectoryResult, ...) define a
  # readable __str__; prefer it over a JSON dump of their fields.
  if hasattr(value, "model_dump"):
    try:
      text = str(value)
      if text and not text.startswith(type(value).__name__ + "("):
        return text
      return json.dumps(value.model_dump(mode="json"), indent=2)
    except Exception:  # pylint: disable=broad-exception-caught
      return str(value)
  try:
    return json.dumps(value, default=str, indent=2)
  except Exception:  # pylint: disable=broad-exception-caught
    return str(value)


def usage_dict(usage: Any) -> dict[str, int]:
  if usage is None:
    return {}
  return {
      "inputTokens": int(getattr(usage, "prompt_token_count", None) or 0),
      "outputTokens": int(getattr(usage, "candidates_token_count", None) or 0),
      "cachedInputTokens": int(
          getattr(usage, "cached_content_token_count", None) or 0
      ),
      "thoughtTokens": int(getattr(usage, "thoughts_token_count", None) or 0),
  }


class Session:
  """Owns the inbox, the agent, and turn sequencing."""

  def __init__(self):
    self.inbox: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
    self.pending: deque[str] = deque()
    self.ending = False
    self.force_exit = False
    self.conversation = None
    self.turn_active = False
    self.cancel_requested = False
    self.emitted_results: set[str] = set()
    self.emitted_calls: dict[str, str] = {}
    self.emitted_steps: set[str] = set()
    # post_tool_call can fire before the step stream reports the call; hold
    # such results until the matching tool_call has been emitted.
    self.pending_results: dict[str, dict[str, Any]] = {}
    # asyncio only keeps weak references to tasks; hold them so the stdin
    # reader (and cancel requests) cannot be garbage-collected mid-session.
    self.background: set[asyncio.Future] = set()

  def spawn(self, awaitable) -> asyncio.Future:
    task = asyncio.ensure_future(awaitable)
    self.background.add(task)
    task.add_done_callback(self.background.discard)
    return task

  async def read_stdin(self) -> None:
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=64 * 1024 * 1024)
    await loop.connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), sys.stdin
    )
    while True:
      line = await reader.readline()
      if not line:
        await self.inbox.put({"type": "end", "force": True, "eof": True})
        return
      line = line.strip()
      if not line:
        continue
      try:
        await self.inbox.put(json.loads(line))
      except json.JSONDecodeError as e:
        emit({"type": "error", "code": "protocol_error", "message": str(e), "fatal": False})

  def handle_control(self, message: dict[str, Any]) -> None:
    kind = message.get("type")
    if kind == "prompt":
      text = message.get("text") or ""
      if text.strip():
        self.pending.append(text)
    elif kind == "cancel":
      self.request_cancel()
    elif kind == "end":
      self.ending = True
      if message.get("force"):
        self.force_exit = True
        self.pending.clear()
        self.request_cancel()
    else:
      emit({"type": "error", "code": "protocol_error", "message": f"Unknown message type {kind!r}", "fatal": False})

  def request_cancel(self) -> None:
    if self.turn_active and self.conversation is not None and not self.cancel_requested:
      self.cancel_requested = True
      self.spawn(self.conversation.cancel())

  async def control_loop(self) -> None:
    while True:
      self.handle_control(await self.inbox.get())

  def make_post_hook(self, ag_hooks):
    session = self

    @ag_hooks.post_tool_call
    def _cyrus_post_tool_call(result):
      # ToolResult.id is the model's call id; step_id matches the TOOL_CALL
      # step id we report in the tool_call event.
      call_id = result.step_id or result.id or ""
      logging.debug("post_tool_call id=%s step_id=%s name=%s", result.id, result.step_id, result.name)
      if call_id in session.emitted_results:
        return
      payload = {
          "type": "tool_result",
          "id": call_id,
          "name": str(getattr(result.name, "value", result.name)),
          "serverName": result.server_name,
          "result": "",
          "error": result.error,
      }
      try:
        payload["result"] = truncate(stringify_result(result.result))
      except Exception as e:  # pylint: disable=broad-exception-caught
        logging.warning("Could not render result of %s: %s", call_id, e)
      if call_id in session.emitted_calls:
        session.emitted_results.add(call_id)
        emit(payload)
      else:
        session.pending_results[call_id] = payload

    return _cyrus_post_tool_call

  def close_tool_call(self, call_id: str, error: str | None) -> None:
    if call_id in self.emitted_results:
      return
    self.emitted_results.add(call_id)
    emit({
        "type": "tool_result",
        "id": call_id,
        "name": self.emitted_calls.get(call_id, ""),
        "serverName": None,
        "result": "",
        "error": error,
    })

  def flush_open_tool_calls(self, cancelled: bool) -> None:
    for call_id in list(self.emitted_calls):
      self.close_tool_call(
          call_id, "Tool call was cancelled" if cancelled else None
      )

  def handle_step(self, step, ag_types) -> None:
    if step.depth != 0 or step.parent_trajectory_id:
      return
    if step.type == ag_types.StepType.TOOL_CALL:
      for call in step.tool_calls:
        call_id = call.id or step.id
        if call_id not in self.emitted_calls:
          name = str(getattr(call.name, "value", call.name))
          self.emitted_calls[call_id] = name
          emit({
              "type": "tool_call",
              "id": call_id,
              "name": name,
              "serverName": call.server_name,
              "args": call.args,
              "path": call.canonical_path,
          })
          logging.debug("tool_call id=%s name=%s", call_id, name)
          early = self.pending_results.pop(call_id, None)
          if early is not None and call_id not in self.emitted_results:
            self.emitted_results.add(call_id)
            emit(early)
      # DONE results arrive via the post_tool_call hook (which carries the
      # output). ERROR/CANCELED steps may never reach the hook, so close them
      # here; anything still open is flushed at the end of the turn.
      if step.status in (ag_types.StepStatus.ERROR, ag_types.StepStatus.CANCELED):
        for call in step.tool_calls:
          self.close_tool_call(
              call.id or step.id,
              step.error
              or (
                  "Tool call was cancelled"
                  if step.status == ag_types.StepStatus.CANCELED
                  else "Tool call failed"
              ),
          )
      return

    if step.status == ag_types.StepStatus.ERROR and step.error:
      key = f"err:{step.id}:{step.error}"
      if key not in self.emitted_steps:
        self.emitted_steps.add(key)
        emit({"type": "step_error", "message": step.error})
      return

    if (
        step.type == ag_types.StepType.TEXT_RESPONSE
        and step.source == ag_types.StepSource.MODEL
        and step.status == ag_types.StepStatus.DONE
        and step.content.strip()
    ):
      key = f"text:{step.id}"
      if key not in self.emitted_steps:
        self.emitted_steps.add(key)
        emit({
            "type": "assistant_text",
            "text": step.content,
            "final": bool(step.is_complete_response),
        })

  async def run_turn(self, text: str, ag_types) -> None:
    conversation = self.conversation
    self.turn_active = True
    self.cancel_requested = False
    control = self.spawn(self.control_loop())
    cancelled = False
    error: tuple[str, str] | None = None
    try:
      await conversation.send(text)
      async for step in conversation.receive_steps():
        self.handle_step(step, ag_types)
    except ag_types.AntigravityCancelledError:
      cancelled = True
    except ag_types.AntigravityExecutionError as e:
      error = (classify_provider_error(str(e)), str(e))
    except BridgeError as e:
      error = (e.code, e.message)
    except asyncio.CancelledError:
      raise
    except Exception as e:  # pylint: disable=broad-exception-caught
      error = (classify_provider_error(str(e)), f"{type(e).__name__}: {e}")
    finally:
      control.cancel()
      try:
        await control
      except asyncio.CancelledError:
        pass
      self.turn_active = False

    if self.cancel_requested:
      cancelled = True
    self.flush_open_tool_calls(cancelled)
    if error and not cancelled:
      emit({"type": "error", "code": error[0], "message": error[1], "fatal": False})
    stop_reason = getattr(conversation, "_last_turn_stop_reason", None)
    emit({
        "type": "turn_complete",
        "cancelled": cancelled,
        "failed": bool(error) and not cancelled,
        "text": conversation.last_response,
        "stopReason": str(getattr(stop_reason, "value", stop_reason) or ""),
        "usage": usage_dict(conversation.last_turn_usage),
        "totalUsage": usage_dict(conversation.total_usage),
    })

  async def main(self) -> int:
    self.spawn(self.read_stdin())
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
      try:
        # Route through the inbox so whichever loop is waiting wakes up.
        loop.add_signal_handler(
            sig,
            lambda: self.inbox.put_nowait({"type": "end", "force": True}),
        )
      except (NotImplementedError, RuntimeError):
        pass

    start = await self.inbox.get()
    if start.get("type") != "start" or not isinstance(start.get("config"), dict):
      raise BridgeError("protocol_error", "First message must be a start message.")
    if start.get("protocol") != PROTOCOL_VERSION:
      raise BridgeError(
          "protocol_error",
          f"Bridge protocol {PROTOCOL_VERSION} does not match runner protocol"
          f" {start.get('protocol')}.",
      )
    cfg = start["config"]

    ag, ag_hooks, ag_types, ag_policy = load_sdk()
    post_hook = self.make_post_hook(ag_hooks)
    agent_config = build_agent_config(cfg, ag, ag_hooks, ag_types, ag_policy, post_hook)

    try:
      agent_cm = ag.Agent(agent_config)
      agent = await agent_cm.__aenter__()
    except BridgeError:
      raise
    except Exception as e:  # pylint: disable=broad-exception-caught
      message = str(e)
      code = classify_provider_error(message)
      if cfg.get("resume") and ("cannot resume" in message or "not found" in message):
        code = "resume_failed"
      elif code == "execution_error":
        code = "harness_start_failed"
      raise BridgeError(code, f"Antigravity harness failed to start: {message}") from e

    exit_code = 0
    try:
      self.conversation = agent.conversation
      sandbox = agent.sandbox_status
      emit({
          "type": "ready",
          "conversationId": cfg["conversationId"],
          "resumed": bool(cfg.get("resume")),
          "sdkVersion": sdk_version(),
          "provider": cfg.get("provider") or "gemini-api",
          "model": cfg.get("model"),
          "enabledTools": cfg.get("enabledTools") or [],
          "approvalMode": cfg.get("approvalMode") or "allowlist",
          "autoAssessment": bool(cfg.get("autoAssessment")),
          "mcpServers": [s["name"] for s in cfg.get("mcpServers") or []],
          "sandbox": (
              {"available": sandbox.available, "reason": sandbox.unavailable_reason}
              if sandbox is not None
              else None
          ),
      })

      announced_idle = False
      while not self.force_exit:
        if self.pending:
          announced_idle = False
          await self.run_turn(self.pending.popleft(), ag_types)
          continue
        if self.ending:
          break
        if not announced_idle:
          emit({"type": "idle"})
          announced_idle = True
        self.handle_control(await self.inbox.get())
    finally:
      try:
        await agent_cm.__aexit__(None, None, None)
      except Exception as e:  # pylint: disable=broad-exception-caught
        logging.warning("Error while stopping Antigravity harness: %s", e)
    return exit_code


def run() -> int:
  session = Session()
  try:
    return asyncio.run(session.main())
  except BridgeError as e:
    emit({"type": "error", "code": e.code, "message": e.message, "fatal": True})
    return 2
  except Exception as e:  # pylint: disable=broad-exception-caught
    emit({
        "type": "error",
        "code": "bridge_crashed",
        "message": f"{type(e).__name__}: {e}",
        "fatal": True,
    })
    return 1
  finally:
    emit({"type": "exit"})


if __name__ == "__main__":
  sys.exit(run())
