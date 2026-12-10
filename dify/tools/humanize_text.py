from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from client import MODES, STRENGTHS, ApiError, api_key, humanize, idempotency_key, rewrite_messages


class HumanizeTextTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage, None, None]:
        text = tool_parameters.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ApiError("invalid_request", "Provide text to rewrite.")
        mode = tool_parameters.get("mode") or "standard"
        strength = tool_parameters.get("strength") or "medium"
        if mode not in MODES or strength not in STRENGTHS:
            raise ApiError(
                "invalid_request",
                "Use mode standard, academic, casual or concise, and strength light, medium or heavy.",
            )
        idem = idempotency_key(tool_parameters.get("idempotency_key"))
        result = humanize(api_key(self.runtime.credentials), text, mode, strength, idem)
        yield from rewrite_messages(self, result)
