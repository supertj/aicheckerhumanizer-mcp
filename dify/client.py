"""Calls to the AI Checker Humanizer REST API, shared by the Dify tools and the provider."""

import hashlib
import json
import math
import re
import threading
from collections.abc import Callable, Mapping
from datetime import UTC
from email.utils import parsedate_to_datetime
from sys import get_int_max_str_digits
from time import monotonic, sleep, time
from typing import Any
from uuid import UUID, uuid4

import httpx

API_BASE = "https://aicheckerhumanizer.com/api/v1"
USER_AGENT = "aicheckerhumanizer-dify/0.1.0"
MODES = ("standard", "academic", "casual", "concise")
STRENGTHS = ("light", "medium", "heavy")
TERMINAL_STATUSES = frozenset({"completed", "partial", "unchanged", "failed", "cancelled"})

DETECT_TIMEOUT = 65  # The synchronous detection endpoint can run for 60 seconds.
OTHER_TIMEOUT = 30
LOOKUP_TIMEOUT = 10  # A task lookup is a quick read; a short timeout keeps the wait close to HUMANIZE_WAIT.
# Dify keeps a tool call open for minutes, but agents and chat apps wait on it,
# so a slow rewrite hands back its task ID instead of blocking for longer.
HUMANIZE_WAIT = 90
POLL_INTERVAL = 3
_IDEMPOTENCY_KEY = re.compile(r"[\x21-\x7e]{1,128}")
# The API keeps an idempotency key for 24 hours from the first request; stop reusing ours earlier.
RETRY_KEY_SECONDS = 23 * 3600
_RETRY_KEYS_MAX = 1000


class ApiError(Exception):
    """A failed call. ``details`` keeps the API's error fields and goes into the message."""

    def __init__(self, code: str, message: str, **details: Any):
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = {"error": code, **details}

    def __str__(self) -> str:
        if len(self.details) == 1:
            return self.message
        return f"{self.message} Details: {json.dumps(self.details, separators=(',', ':'))}"


def api_key(credentials: Mapping[str, Any]) -> str:
    key = credentials.get("api_key")
    key = key.strip() if isinstance(key, str) else ""
    if not key:
        raise ApiError(
            "missing_api_key",
            "Add your AI Checker Humanizer API key in the plugin's authorization settings.",
        )
    if not key.isascii() or not key.isprintable():
        raise ApiError("invalid_api_key", "The API key contains invalid characters.")
    return key


def idempotency_key(value: Any) -> str | None:
    """The caller's key, or None when the caller left it empty."""
    if value is None or value == "":
        return None
    if not isinstance(value, str) or not _IDEMPOTENCY_KEY.fullmatch(value):
        raise ApiError(
            "invalid_request", "Use 1 to 128 visible ASCII characters (! through ~) for idempotency_key."
        )
    return value


# Idempotency keys by request fingerprint, for calls that leave idempotency_key empty. Dify's
# retry-on-failure calls the tool again with the same inputs and no key; with a fresh key each
# time, a retry after a lost response could run and bill the same work twice. So a call takes the
# key already registered for its inputs, or registers a new one before sending, and the key stays
# until the API gives a definite answer for it. Identical calls running at the same time therefore
# share one key and get the same result. The expiry counts from the first use, inside the API's
# 24-hour window. Only a SHA-256 of the inputs is kept, never the text.
_retry_keys: dict[str, tuple[str, float]] = {}
_retry_lock = threading.Lock()


def _answered(error: ApiError) -> bool:
    """Whether the API looked at this key and turned the request down, so the key can be dropped.

    The API checks the idempotency key before anything but the rate limit, so any other 4xx means
    no earlier attempt with this key was accepted. 409 (still in progress) and 429 leave it open.
    """
    status = error.details.get("httpStatus")
    return isinstance(status, int) and 400 <= status < 500 and status not in (409, 429)


def with_idempotency_key(provided: Any, fingerprint: list[Any], call: Callable[[str], Any]) -> Any:
    """Run ``call`` with the caller's key, or the key registered for these inputs."""
    key = idempotency_key(provided)
    if key is not None:
        return call(key)
    digest = hashlib.sha256(json.dumps(fingerprint).encode()).hexdigest()
    with _retry_lock:
        now = monotonic()
        for stale in [item for item, (_, until) in _retry_keys.items() if until <= now]:
            del _retry_keys[stale]
        if digest in _retry_keys:
            key = _retry_keys[digest][0]
        else:
            if len(_retry_keys) >= _RETRY_KEYS_MAX:
                _retry_keys.pop(next(iter(_retry_keys)))
            key = str(uuid4())
            _retry_keys[digest] = (key, now + RETRY_KEY_SECONDS)

    def forget():
        with _retry_lock:
            if _retry_keys.get(digest, (None,))[0] == key:
                del _retry_keys[digest]

    try:
        result = call(key)
    except ApiError as error:
        if _answered(error):
            forget()
        raise
    forget()
    return result


def task_id(value: Any) -> str | None:
    if isinstance(value, str):
        try:
            return str(UUID(value.strip()))
        except ValueError:
            pass
    return None


def _retry_after(header: str | None) -> int | None:
    if not header:
        return None
    header = header.strip()
    if header.isascii() and header.isdecimal():
        limit = get_int_max_str_digits()
        if limit and len(header) > limit:
            return None
        return int(header)
    try:
        when = parsedate_to_datetime(header)
        if when.tzinfo is None:
            when = when.replace(tzinfo=UTC)
        return max(0, math.ceil(when.timestamp() - time()))
    except (ValueError, OverflowError, OSError):
        return None


def _retryable(code: str, status: int | None) -> bool:
    """Whether the request may have been accepted, so a retry must reuse its key."""
    return (
        code in ("network_error", "in_progress")
        or (code == "invalid_response" and status is None)
        or (status is not None and 500 <= status < 600)
    )


def request(
    key: str,
    method: str,
    path: str,
    *,
    timeout: float,
    body: Mapping[str, Any] | None = None,
    idempotency_key: str | None = None,
) -> tuple[dict[str, Any], int | None]:
    """Send one request and return the JSON object and Retry-After seconds.

    Raises ApiError for network failures, non-2xx replies and bodies that aren't a JSON object.
    When the request may have been accepted, the error carries ``idempotency_key`` for a safe retry.
    """
    headers = {
        "Authorization": f"Bearer {key}",
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }
    if idempotency_key is not None:
        headers["Idempotency-Key"] = idempotency_key
    try:
        # httpx doesn't follow redirects by default, so the key and text only go to this host.
        response = httpx.request(
            method,
            f"{API_BASE}{path}",
            headers=headers,
            json=body,
            timeout=timeout,
        )
    except httpx.HTTPError:
        raise _error("network_error", "Could not reach AI Checker Humanizer.", None, {}, idempotency_key) from None

    status = response.status_code
    retry_after = _retry_after(response.headers.get("Retry-After"))
    try:
        payload = response.json()
    except (ValueError, RecursionError):
        payload = None

    # A replay can wrap the expired task view in HTTP 202.
    if status == 202 and isinstance(payload, dict) and payload.get("error") == "result_expired":
        status = 410
    if not 200 <= status < 300:
        fields = dict(payload) if isinstance(payload, dict) else {}
        if retry_after is not None:
            fields.setdefault("retryAfter", retry_after)
        message = fields.pop("message", None)
        code = fields.pop("error", None)
        code = code if isinstance(code, str) and code else "http_error"
        text = f"AI Checker Humanizer returned HTTP {status}."
        if isinstance(message, str) and message:
            text = f"{text} {message}"
        raise _error(code, text, status, fields, idempotency_key)
    if not isinstance(payload, dict) or "error" in payload:
        raise _error(
            "invalid_response", "AI Checker Humanizer returned an invalid response.", None, {}, idempotency_key
        )
    return payload, retry_after


def _error(code, message, status, fields, key):
    details = dict(fields)
    if status is not None:
        details["httpStatus"] = status
    if key is not None and _retryable(code, status):
        details["idempotency_key"] = key
        message = (
            f"{message} The request may have used credits. To avoid using credits twice, "
            "retry within 24 hours with the same text, options and idempotency_key."
        )
    return ApiError(code, message, **details)


def detect(key: str, text: str, idem: str) -> dict[str, Any]:
    result, _ = request(key, "POST", "/detect", timeout=DETECT_TIMEOUT, body={"text": text}, idempotency_key=idem)
    if not {"score", "verdict"} <= result.keys():
        raise _error(
            "invalid_response", "AI Checker Humanizer returned an invalid response.", None, {}, idem
        )
    return result


def get_task(key: str, task: str, *, timeout: float = LOOKUP_TIMEOUT) -> tuple[dict[str, Any], int | None]:
    try:
        result, retry_after = request(key, "GET", f"/humanize/{task}", timeout=timeout)
    except ApiError as error:
        error.details.setdefault("taskId", task)
        if error.code == "result_expired" and isinstance(error.details.get("status"), str):
            error.details.setdefault("taskStatus", error.details["status"])
        raise
    if not isinstance(result.get("status"), str):
        raise ApiError(
            "invalid_response", "The rewrite response did not include a valid status.", taskId=task
        )
    result["taskId"] = task
    return result, retry_after


def humanize(key: str, text: str, mode: str, strength: str, idem: str) -> dict[str, Any]:
    """Submit a rewrite and poll until it finishes or HUMANIZE_WAIT runs out.

    An unfinished rewrite comes back with ``taskId`` and no terminal status; pass the ID to get_task.
    """
    deadline = monotonic() + HUMANIZE_WAIT
    result, retry_after = request(
        key, "POST", "/humanize", timeout=OTHER_TIMEOUT,
        body={"text": text, "mode": mode, "strength": strength}, idempotency_key=idem,
    )
    task = task_id(result.get("taskId"))
    if task is None:
        raise _error(
            "invalid_response", "The rewrite response did not include a valid task ID.", None, {}, idem
        )

    info: dict[str, Any] = {"taskId": task, "idempotency_key": idem}
    # Keep submission metadata if the task lookup omits it.
    for field in ("skippedWords", "replayed"):
        if field in result:
            info[field] = result[field]
    while True:
        status = result.get("status")
        if isinstance(status, str) and status in TERMINAL_STATUSES:
            return {**info, **result, "taskId": task}
        # Keep the latest fields (expiresAt, creditsReserved, units...) for a task that is still running.
        pending = {**info, **result, "taskId": task}
        # A replay without a status can be checked at once unless Retry-After says to wait.
        delay = max(POLL_INTERVAL if isinstance(status, str) else 0, retry_after or 0)
        if delay >= deadline - monotonic():
            return pending
        if delay:
            sleep(delay)
        remaining = deadline - monotonic()
        if remaining <= 0:
            return pending
        try:
            result, retry_after = get_task(key, task, timeout=min(LOOKUP_TIMEOUT, remaining))
        except ApiError as error:
            if error.code == "result_expired":
                raise
            # The task was accepted and can still finish: hand back its ID instead of failing the call.
            pending["lookupError"] = {name: value for name, value in error.details.items() if name != "taskId"}
            return pending


def rewrite_text(result: dict[str, Any]) -> str:
    """The tool's text output: the rewritten text, or a sentence saying where the task stands.

    Tasks that ended without a rewrite lose their idempotency_key: reusing it would return the same task.
    """
    status = result.get("status")
    task = result.get("taskId")
    output = result.get("output")
    if status not in TERMINAL_STATUSES:
        text = f"The rewrite is still running as task {task}. Call Get Humanize Result with this task ID to get the text."
        lookup = result.get("lookupError")
        if isinstance(lookup, dict):
            status_note = f" (HTTP {lookup['httpStatus']})" if "httpStatus" in lookup else ""
            text = f"{text} Checking its status failed just now{status_note}."
            if isinstance(lookup.get("retryAfter"), int):
                text = f"{text} Wait {lookup['retryAfter']} seconds before checking again."
        return text
    if isinstance(output, str) and output:
        return output
    message = result.get("message")
    if result.get("reason") == "not_humanized" or status in ("failed", "cancelled"):
        result.pop("idempotency_key", None)
        if not (result.get("reason") == "not_humanized" and isinstance(message, str) and message):
            advice = "To retry, call Humanize Text again with a new idempotency_key or leave it empty."
            message = f"{message} {advice}" if isinstance(message, str) and message else advice
            result["message"] = message
    if isinstance(message, str) and message:
        return message
    reason = result.get("reason")
    return f"The rewrite ended with status {status}" + (f" ({reason})." if isinstance(reason, str) else ".")


def rewrite_messages(tool, result: dict[str, Any]):
    """Messages for a rewrite: text (the rewritten text or the task's state), the JSON result and three variables."""
    text = rewrite_text(result)
    output = result.get("output")
    status = result.get("status")
    yield tool.create_text_message(text)
    yield tool.create_json_message(result)
    yield tool.create_variable_message("output", output if isinstance(output, str) else "")
    yield tool.create_variable_message("status", status if isinstance(status, str) else "")
    yield tool.create_variable_message("task_id", result.get("taskId") or "")
