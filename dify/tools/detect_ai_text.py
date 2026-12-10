from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from client import ApiError, api_key, detect, idempotency_key


def summary(result: dict[str, Any]) -> str:
    score = result.get("score")
    verdict = result.get("verdict")
    if not isinstance(verdict, dict):
        reason = result.get("reason")
        return f"No verdict ({reason})." if isinstance(reason, str) else "No verdict."
    if verdict.get("basis") == "per_language":
        parts = "; ".join(
            f"{part.get('language')}: {part.get('label')}"
            for part in verdict.get("parts") or []
            if isinstance(part, dict)
        )
        return f"AI score {score}/100. Verdicts by language: {parts}."
    return f"AI score {score}/100. Verdict: {verdict.get('label')}."


class DetectAITextTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage, None, None]:
        text = tool_parameters.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ApiError("invalid_request", "Provide text to check.")
        idem = idempotency_key(tool_parameters.get("idempotency_key"))
        result = detect(api_key(self.runtime.credentials), text, idem)
        yield self.create_text_message(summary(result))
        yield self.create_json_message(result)
        yield self.create_variable_message("score", result.get("score"))
