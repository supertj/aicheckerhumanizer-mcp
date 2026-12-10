from typing import Any

from dify_plugin import ToolProvider
from dify_plugin.errors.tool import ToolProviderCredentialValidationError

from client import OTHER_TIMEOUT, ApiError, api_key, request


class AICheckerHumanizerProvider(ToolProvider):
    def _validate_credentials(self, credentials: dict[str, Any]) -> None:
        # The balance lookup needs a valid key and uses no credits.
        try:
            request(api_key(credentials), "GET", "/balance", timeout=OTHER_TIMEOUT)
        except ApiError as error:
            raise ToolProviderCredentialValidationError(str(error)) from None
