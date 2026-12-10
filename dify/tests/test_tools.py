from uuid import UUID

import pytest
from conftest import KEY
from dify_plugin.errors.tool import ToolProviderCredentialValidationError

TASK_ID = "74b33b79-d17b-4f1a-b765-9a952f01d270"
TEXT = "Remote work has fundamentally transformed the way modern organizations operate and communicate."

# Shapes copied from site/lib/server/api (publicDetection, apiTaskView, apiStartHumanize).
DETECTION = {
    "score": 87,
    "verdict": {"basis": "dominant_language", "language": "en", "words": 207, "label": "likely_ai"},
    "reason": None,
    "supportedWords": 207,
    "scoredWords": 207,
    "languages": [
        {"language": "en", "sentenceLevel": True, "supportedWords": 207, "scoredWords": 207, "score": 87,
         "label": "likely_ai"},
    ],
    "sentences": [
        {"start": 0, "end": 95, "text": TEXT, "language": "en", "words": 12, "score": 100, "color": "ai"},
    ],
    "creditsCharged": 207,
    "creditsRemaining": 4793,
}
ACCEPTED = {
    "taskId": TASK_ID, "status": "queued", "creditsReserved": 215, "creditsRemaining": 4785,
    "expiresAt": "2026-12-10T19:02:41Z", "skippedWords": 3, "output": None,
    "units": [{"start": 0, "end": 95, "text": TEXT, "status": "pending"}],
}
COMPLETED = {
    "taskId": TASK_ID, "status": "completed", "paragraphsAligned": True, "output": "Remote work changed how teams talk.",
    "units": [{"start": 0, "end": 95, "text": TEXT, "status": "succeeded", "output": "Remote work changed how teams talk."}],
    "creditsReserved": 215, "creditsCharged": 215, "creditsRemaining": 4785, "expiresAt": "2026-12-10T19:02:41Z",
}


def test_plugin_loads_through_the_sdk(registration):
    tools = registration.tools_mapping["aicheckerhumanizer"][2]
    assert sorted(tools) == ["detect_ai_text", "get_humanize_result", "humanize_text"]
    provider = registration.tools_configuration[0]
    assert [item.name for item in provider.credentials_schema] == ["api_key"]
    assert registration.configuration.version == "0.1.0"


def test_detect_returns_summary_json_and_score(api, run_tool):
    api.reply(200, DETECTION)
    result = run_tool("detect_ai_text", {"text": TEXT})

    assert result["text"] == ["AI score 87/100. Verdict: likely_ai."]
    assert result["json"] == [DETECTION]
    assert result["variables"] == {"has_verdict": 1, "score": 87}
    sent = api.requests[0]
    assert (sent["method"], sent["path"]) == ("POST", "/api/v1/detect")
    assert sent["body"] == {"text": TEXT}
    assert sent["headers"]["authorization"] == f"Bearer {KEY}"
    assert sent["headers"]["user-agent"].startswith("aicheckerhumanizer-dify/")
    UUID(sent["headers"]["idempotency-key"])


def test_detect_passes_the_callers_idempotency_key(api, run_tool):
    api.reply(200, {**DETECTION, "replayed": True})
    run_tool("detect_ai_text", {"text": TEXT, "idempotency_key": "essay-42"})
    assert api.requests[0]["headers"]["idempotency-key"] == "essay-42"


def test_detect_without_verdict_reports_reason(api, run_tool):
    api.reply(200, {"score": None, "verdict": None, "reason": "too_short", "supportedWords": 12, "scoredWords": 0,
                    "languages": [], "sentences": [], "creditsCharged": 0, "creditsRemaining": 5000})
    result = run_tool("detect_ai_text", {"text": TEXT})
    assert result["text"] == ["No verdict (too_short)."]
    assert result["variables"] == {"has_verdict": 0}


def test_detect_summarizes_per_language_verdicts(api, run_tool):
    verdict = {"basis": "per_language", "parts": [
        {"language": "en", "words": 300, "label": "likely_ai"},
        {"language": "es", "words": 250, "label": "mixed"},
    ]}
    api.reply(200, {**DETECTION, "score": 64, "verdict": verdict})
    result = run_tool("detect_ai_text", {"text": TEXT})
    assert result["text"] == ["AI score 64/100. Verdicts by language: en: likely_ai; es: mixed."]


@pytest.mark.parametrize("text", ["", "   ", None])
def test_detect_rejects_empty_text_without_a_request(api, run_tool, text):
    with pytest.raises(Exception, match="Provide text to check"):
        run_tool("detect_ai_text", {"text": text})
    assert api.requests == []


@pytest.mark.parametrize("key", ["has space", "x" * 129, "naïve"])
def test_detect_rejects_bad_idempotency_keys(api, run_tool, key):
    with pytest.raises(Exception, match="idempotency_key"):
        run_tool("detect_ai_text", {"text": TEXT, "idempotency_key": key})
    assert api.requests == []


def test_missing_api_key_is_reported_before_any_request(api, run_tool):
    with pytest.raises(Exception, match="API key"):
        run_tool("detect_ai_text", {"text": TEXT}, credentials={"api_key": "  "})
    assert api.requests == []


def test_server_error_returns_the_retry_key(api, run_tool, client_module):
    api.reply(503, {"error": "detection_unavailable", "message": "Detection is temporarily unavailable. Retry shortly.",
                    "retryAfter": 5}, {"Retry-After": "5"})
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("detect_ai_text", {"text": TEXT, "idempotency_key": "essay-42"})
    error = raised.value
    assert error.code == "detection_unavailable"
    assert error.details["httpStatus"] == 503
    assert error.details["retryAfter"] == 5
    assert error.details["idempotency_key"] == "essay-42"
    assert "essay-42" in str(error) and "using credits twice" in str(error)


def test_rejected_request_does_not_offer_a_retry_key(api, run_tool, client_module):
    api.reply(402, {"error": "insufficient_credits", "message": "Not enough API credits for this request.",
                    "creditsRemaining": 10, "creditsNeeded": 207})
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("detect_ai_text", {"text": TEXT})
    error = raised.value
    assert error.details == {"error": "insufficient_credits", "creditsRemaining": 10, "creditsNeeded": 207,
                             "httpStatus": 402}
    assert str(error).startswith("AI Checker Humanizer returned HTTP 402. Not enough API credits")


def test_network_error_returns_the_retry_key(unreachable, run_tool, client_module):
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("detect_ai_text", {"text": TEXT, "idempotency_key": "essay-42"})
    assert raised.value.code == "network_error"
    assert raised.value.details["idempotency_key"] == "essay-42"


def test_non_json_success_is_an_invalid_response_with_retry_key(api, run_tool, client_module):
    api.reply(200, b"<html>gateway</html>")
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("detect_ai_text", {"text": TEXT, "idempotency_key": "essay-42"})
    assert raised.value.code == "invalid_response"
    assert raised.value.details["idempotency_key"] == "essay-42"


def test_redirects_are_not_followed(api, run_tool, client_module):
    api.reply(302, b"", {"Location": "https://example.com/steal"})
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("detect_ai_text", {"text": TEXT})
    assert raised.value.details["httpStatus"] == 302
    assert len(api.requests) == 1


def test_humanize_polls_until_the_rewrite_is_done(api, run_tool, clock):
    api.reply(202, ACCEPTED)
    api.reply(200, {**ACCEPTED, "status": "running"})
    api.reply(200, COMPLETED)
    result = run_tool("humanize_text", {"text": TEXT, "mode": "casual", "strength": None})

    assert result["text"] == ["Remote work changed how teams talk."]
    assert result["variables"] == {"output": "Remote work changed how teams talk.", "status": "completed",
                                   "task_id": TASK_ID}
    payload = result["json"][0]
    assert payload["creditsCharged"] == 215
    assert payload["skippedWords"] == 3
    UUID(payload["idempotency_key"])
    post, first, second = api.requests
    assert post["body"] == {"text": TEXT, "mode": "casual", "strength": "medium"}
    assert post["headers"]["idempotency-key"] == payload["idempotency_key"]
    assert first["path"] == second["path"] == f"/api/v1/humanize/{TASK_ID}"
    assert "idempotency-key" not in first["headers"]
    assert clock.sleeps == [3, 3]


def test_humanize_returns_the_task_when_the_wait_runs_out(api, run_tool, client_module, clock):
    api.reply(202, ACCEPTED)
    for _ in range(40):
        api.reply(200, {**ACCEPTED, "status": "running"})
    result = run_tool("humanize_text", {"text": TEXT, "idempotency_key": "post-7"})

    assert result["variables"] == {"output": "", "status": "running", "task_id": TASK_ID}
    payload = result["json"][0]
    assert {key: payload[key] for key in ("taskId", "idempotency_key", "skippedWords", "status")} == {
        "taskId": TASK_ID, "idempotency_key": "post-7", "skippedWords": 3, "status": "running"}
    assert payload["expiresAt"] == ACCEPTED["expiresAt"]
    assert payload["creditsReserved"] == 215
    assert "Get Humanize Result" in result["text"][0]
    assert clock.seconds < client_module.HUMANIZE_WAIT


def test_humanize_honors_retry_after_on_a_replay(api, run_tool, clock):
    api.reply(202, {"taskId": TASK_ID, "replayed": True}, {"Retry-After": "7"})
    api.reply(200, COMPLETED)
    result = run_tool("humanize_text", {"text": TEXT, "idempotency_key": "post-7"})
    assert clock.sleeps == [7]
    assert result["json"][0]["replayed"] is True
    assert result["variables"]["status"] == "completed"


def test_humanize_not_humanized_drops_the_old_key(api, run_tool, clock):
    message = "The rewrite didn't read as human, so no credits were charged."
    api.reply(202, ACCEPTED)
    api.reply(200, {**COMPLETED, "status": "failed", "reason": "not_humanized", "message": message, "output": None,
                    "creditsCharged": 0})
    result = run_tool("humanize_text", {"text": TEXT, "idempotency_key": "post-7"})
    assert result["text"] == [message]
    assert "idempotency_key" not in result["json"][0]
    assert result["variables"] == {"output": "", "status": "failed", "task_id": TASK_ID}


def test_humanize_failed_task_gets_retry_advice(api, run_tool, clock):
    api.reply(202, {**ACCEPTED, "status": "failed", "reason": "queue_timeout", "output": None})
    result = run_tool("humanize_text", {"text": TEXT})
    assert "new idempotency_key" in result["text"][0]
    assert "idempotency_key" not in result["json"][0]
    assert len(api.requests) == 1


def test_humanize_expired_replay_is_an_error(api, run_tool, client_module, clock):
    api.reply(202, {"error": "result_expired", "message": "The result has expired.", "taskId": TASK_ID,
                    "status": "completed", "replayed": True, "creditsCharged": 215})
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("humanize_text", {"text": TEXT, "idempotency_key": "post-7"})
    assert raised.value.details["httpStatus"] == 410
    assert raised.value.details["taskId"] == TASK_ID
    assert "idempotency_key" not in raised.value.details
    assert len(api.requests) == 1


def test_humanize_lookup_error_returns_the_accepted_task(api, run_tool, clock):
    api.reply(202, ACCEPTED)
    api.reply(429, {"error": "rate_limited", "message": "Hourly or concurrent request limit reached.",
                    "retryAfter": 60}, {"Retry-After": "60"})
    result = run_tool("humanize_text", {"text": TEXT})
    lookup = result["json"][0]["lookupError"]
    assert (lookup["error"], lookup["httpStatus"], lookup["retryAfter"]) == ("rate_limited", 429, 60)
    assert result["variables"] == {"output": "", "status": "queued", "task_id": TASK_ID}
    assert "(HTTP 429)" in result["text"][0] and "Wait 60 seconds" in result["text"][0]


def test_a_retry_after_an_uncertain_failure_reuses_the_key(api, run_tool, client_module):
    api.reply(503, {"error": "unavailable", "message": "The service is temporarily unavailable."})
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("detect_ai_text", {"text": TEXT})
    first_key = raised.value.details["idempotency_key"]

    api.reply(200, {**DETECTION, "replayed": True})
    run_tool("detect_ai_text", {"text": TEXT})
    api.reply(200, DETECTION)
    run_tool("detect_ai_text", {"text": TEXT})

    keys = [sent["headers"]["idempotency-key"] for sent in api.requests]
    assert keys[0] == keys[1] == first_key
    assert keys[2] != first_key


def test_uncertain_keys_are_kept_per_input_and_not_after_a_rejection(api, run_tool, client_module, clock):
    api.reply(503, {"error": "unavailable", "message": "The service is temporarily unavailable."})
    with pytest.raises(client_module.ApiError):
        run_tool("humanize_text", {"text": TEXT})
    api.reply(402, {"error": "insufficient_credits", "message": "Not enough API credits for this request."})
    with pytest.raises(client_module.ApiError):
        run_tool("humanize_text", {"text": TEXT, "mode": "casual"})
    api.reply(402, {"error": "insufficient_credits", "message": "Not enough API credits for this request."})
    with pytest.raises(client_module.ApiError):
        run_tool("humanize_text", {"text": TEXT})
    api.reply(202, ACCEPTED)
    api.reply(200, COMPLETED)
    run_tool("humanize_text", {"text": TEXT})

    keys = [sent["headers"].get("idempotency-key") for sent in api.requests if sent["method"] == "POST"]
    assert keys[1] != keys[0]
    assert keys[2] == keys[0]
    assert keys[3] != keys[0]


def test_retry_keys_expire_counting_from_the_first_attempt(api, run_tool, client_module, clock):
    for _ in range(2):
        api.reply(503, {"error": "unavailable", "message": "The service is temporarily unavailable."})
        with pytest.raises(client_module.ApiError):
            run_tool("detect_ai_text", {"text": TEXT})
        clock.seconds += client_module.RETRY_KEY_SECONDS - 60
    api.reply(200, DETECTION)
    run_tool("detect_ai_text", {"text": TEXT})
    first, second, third = (sent["headers"]["idempotency-key"] for sent in api.requests)
    assert first == second != third
    assert client_module._retry_keys == {}


def test_rate_limited_retry_keeps_the_key(api, run_tool, client_module):
    api.reply(503, {"error": "unavailable", "message": "The service is temporarily unavailable."})
    api.reply(429, {"error": "rate_limited", "message": "Hourly or concurrent request limit reached.", "retryAfter": 9})
    api.reply(409, {"error": "in_progress", "message": "Still being processed.", "retryAfter": 2})
    for _ in range(3):
        with pytest.raises(client_module.ApiError):
            run_tool("detect_ai_text", {"text": TEXT})
    api.reply(200, {**DETECTION, "replayed": True})
    run_tool("detect_ai_text", {"text": TEXT})
    keys = {sent["headers"]["idempotency-key"] for sent in api.requests}
    assert len(keys) == 1


def test_identical_calls_in_flight_share_one_key(client_module):
    seen = []

    def outer(key):
        seen.append(key)
        client_module.with_idempotency_key(None, ["detect", "k", "same"], seen.append)
        client_module.with_idempotency_key(None, ["detect", "k", "other"], seen.append)
        return {}

    client_module.with_idempotency_key(None, ["detect", "k", "same"], outer)
    assert seen[0] == seen[1] != seen[2]
    assert client_module._retry_keys == {}


def test_a_callers_key_bypasses_the_registry(client_module):
    seen = []
    client_module.with_idempotency_key("mine-1", ["detect", "k", "same"], seen.append)
    assert seen == ["mine-1"]
    assert client_module._retry_keys == {}


def test_humanize_lookup_network_failure_returns_the_task(api, run_tool, client_module, clock, monkeypatch):
    api.reply(202, ACCEPTED)
    original = client_module.request

    def flaky(key, method, path, **kwargs):
        if method == "GET":
            raise client_module.ApiError("network_error", "Could not reach AI Checker Humanizer.")
        return original(key, method, path, **kwargs)

    monkeypatch.setattr(client_module, "request", flaky)
    result = run_tool("humanize_text", {"text": TEXT, "idempotency_key": "post-7"})
    assert result["json"][0]["lookupError"] == {"error": "network_error"}
    assert result["variables"]["task_id"] == TASK_ID
    assert "Checking its status failed" in result["text"][0]


def test_humanize_submission_network_error_returns_the_retry_key(unreachable, run_tool, client_module):
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("humanize_text", {"text": TEXT, "idempotency_key": "post-7"})
    assert raised.value.details["idempotency_key"] == "post-7"


def test_humanize_rejects_unknown_mode(api, run_tool):
    with pytest.raises(Exception, match="mode standard"):
        run_tool("humanize_text", {"text": TEXT, "mode": "poetic"})
    assert api.requests == []


def test_get_result_returns_the_rewrite(api, run_tool):
    api.reply(200, COMPLETED)
    result = run_tool("get_humanize_result", {"task_id": TASK_ID.upper()})
    assert api.requests[0]["path"] == f"/api/v1/humanize/{TASK_ID}"
    assert result["text"] == ["Remote work changed how teams talk."]
    assert result["variables"]["task_id"] == TASK_ID


def test_get_result_reports_expired_task_status(api, run_tool, client_module):
    api.reply(410, {"error": "result_expired", "message": "The result has expired.", "taskId": TASK_ID,
                    "status": "completed", "creditsCharged": 215, "expiredAt": "2026-12-10T19:02:41Z"})
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("get_humanize_result", {"task_id": TASK_ID})
    assert raised.value.details["taskStatus"] == "completed"
    assert raised.value.details["creditsCharged"] == 215


@pytest.mark.parametrize("task", ["", "not-a-task", None])
def test_get_result_rejects_bad_task_ids(api, run_tool, task):
    with pytest.raises(Exception, match="task ID"):
        run_tool("get_humanize_result", {"task_id": task})
    assert api.requests == []


def test_credentials_are_checked_with_a_balance_lookup(api, registration):
    api.reply(200, {"creditsRemaining": 5000, "batches": []})
    provider = registration.get_tool_provider_cls("aicheckerhumanizer")()
    provider.validate_credentials({"api_key": KEY})
    assert (api.requests[0]["method"], api.requests[0]["path"]) == ("GET", "/api/v1/balance")


def test_invalid_key_fails_credential_validation(api, registration):
    api.reply(401, {"error": "unauthorized", "message": "The API key is missing, invalid or revoked."})
    provider = registration.get_tool_provider_cls("aicheckerhumanizer")()
    with pytest.raises(ToolProviderCredentialValidationError, match="invalid or revoked"):
        provider.validate_credentials({"api_key": KEY})
    assert KEY not in str(api.requests[0]["body"])


def test_humanize_expired_during_polling_is_an_error(api, run_tool, client_module, clock):
    api.reply(202, ACCEPTED)
    api.reply(410, {"error": "result_expired", "message": "The result has expired.", "taskId": TASK_ID,
                    "status": "completed", "creditsCharged": 215})
    with pytest.raises(client_module.ApiError) as raised:
        run_tool("humanize_text", {"text": TEXT})
    assert raised.value.details["taskStatus"] == "completed"
    assert raised.value.details["taskId"] == TASK_ID
