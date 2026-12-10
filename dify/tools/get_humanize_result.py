from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from client import ApiError, api_key, get_task, rewrite_messages, task_id


class GetHumanizeResultTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage, None, None]:
        task = task_id(tool_parameters.get("task_id"))
        if task is None:
            raise ApiError("invalid_request", "Provide the task ID returned by Humanize Text.")
        result, _ = get_task(api_key(self.runtime.credentials), task)
        yield from rewrite_messages(self, result)
