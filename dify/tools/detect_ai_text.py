from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from client import ApiError, api_key, detect, with_idempotency_key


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
        key = api_key(self.runtime.credentials)
        result = with_idempotency_key(
            tool_parameters.get("idempotency_key"),
            ["detect", key, text],
            lambda idem: detect(key, text, idem),
        )
        score = result.get("score")
        yield self.create_text_message(summary(result))
        yield self.create_json_message(result)
        # Dify rejects null variables, so a result without a verdict sets only has_verdict.
        # It's 1 or 0 because IF/ELSE nodes in Dify 1.6 compare numbers but not booleans.
        yield self.create_variable_message("has_verdict", 1 if isinstance(result.get("verdict"), dict) else 0)
        if isinstance(score, int | float) and not isinstance(score, bool):
            yield self.create_variable_message("score", score)
