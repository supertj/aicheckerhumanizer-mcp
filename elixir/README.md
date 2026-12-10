# AiCheckerHumanizer

Elixir client for AI Checker Humanizer, built on Req. It wraps the [AI detector API](https://aicheckerhumanizer.com/ai-detector-api) and the [AI humanizer API](https://aicheckerhumanizer.com/ai-humanizer-api).

## Installation

```elixir
def deps do
  [
    {:ai_checker_humanizer, "~> 0.1.0"}
  ]
end
```

Create an API key on your [account page](https://aicheckerhumanizer.com/account#api) and set `AICHECKERHUMANIZER_API_KEY`, or pass `api_key:` to `AiCheckerHumanizer.new/1`.

## Usage

```elixir
client = AiCheckerHumanizer.new()

{:ok, result} = AiCheckerHumanizer.detect(client, text)
result["score"]      # 0–100, or nil with result["reason"] when there is no verdict
result["verdict"]    # %{"label" => "likely_ai" | "mixed" | "likely_human", ...}

{:ok, task} = AiCheckerHumanizer.humanize(client, text, mode: :academic, strength: :medium)
task["status"]       # "completed", "partial", "unchanged", "failed" or "cancelled"
task["output"]       # the full text with rewritten paragraphs, when there is one

{:ok, %{"creditsRemaining" => credits}} = AiCheckerHumanizer.balance(client)
```

Responses are the API's JSON, decoded into maps with string keys. Detection takes up to 10,000 words. Rewriting takes up to 3,000 words, in `:standard`, `:academic`, `:casual` or `:concise` mode and `:light`, `:medium` or `:heavy` strength.

`humanize/3` submits the text and checks the task every 3 seconds. Once the server accepts the rewrite, it waits up to 2 minutes by default (`:max_wait`, in milliseconds). Pass `max_wait: 0` to get the task back right away, then call `get_humanize_result/2` with `task["taskId"]`. Rewritten text can be fetched for about 70 minutes after submission.

## Errors and retries

Failures come back as `{:error, %AiCheckerHumanizer.Error{}}`, with the HTTP `status`, the API's error `code` (for example `"insufficient_credits"` or `"rate_limited"`), a `message` and `retry_after` in seconds when the server sends one.

The client retries dropped connections (not timeouts), 5xx responses and short `Retry-After` waits up to twice. Each check and rewrite request carries an idempotency key, generated if you don't pass `:idempotency_key`, so retrying with the same key, text and options within 24 hours won't charge twice.

- If the server may have accepted a request but the response was lost, the error's `idempotency_key` is set. Send the same text and options again with `idempotency_key: error.idempotency_key`.
- Once a rewrite is accepted, every error also carries its `task_id`. If the task is still running when `:max_wait` runs out, the code is `"wait_timeout"`.
- A `"failed"` or `"cancelled"` task keeps its key. To try again, leave `:idempotency_key` out or pass a new one.

```elixir
case AiCheckerHumanizer.humanize(client, text) do
  {:ok, %{"status" => status} = task} when status in ["completed", "partial"] ->
    task["output"]

  {:ok, task} ->
    {:no_rewrite, task["reason"]}

  {:error, %AiCheckerHumanizer.Error{task_id: task_id}} when is_binary(task_id) ->
    AiCheckerHumanizer.get_humanize_result(client, task_id)

  {:error, error} ->
    {:error, error}
end
```

## Credits

Detection costs 1 credit per scored word, only when the API returns a verdict. Rewriting costs 5 credits per original word in each chunk it rewrites successfully. Chunks under 10 words count as 10. A task with reason `"not_humanized"` uses no credits.

See the [API documentation](https://aicheckerhumanizer.com/docs/api) for every response field, error code and limit.

## Testing your code

Pass Req options through `:req_options` to stub the API with `Req.Test`. This needs `{:plug, "~> 1.20", only: :test}` in your deps.

```elixir
client = AiCheckerHumanizer.new(api_key: "test", req_options: [plug: {Req.Test, MyApp.AiStub}])

Req.Test.stub(MyApp.AiStub, fn conn ->
  Req.Test.json(conn, %{"score" => 12, "verdict" => %{"label" => "likely_human"}})
end)
```

## License

MIT
