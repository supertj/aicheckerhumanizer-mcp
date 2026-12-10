defmodule AiCheckerHumanizer do
  @moduledoc """
  Client for the AI Checker Humanizer REST API.

  Create a client with `new/1`, then call `detect/3`, `humanize/3`,
  `get_humanize_result/2` or `balance/1`. Every function returns `{:ok, map}` with the
  decoded JSON body (string keys, as the API sends them) or
  `{:error, %AiCheckerHumanizer.Error{}}`.

      client = AiCheckerHumanizer.new(api_key: System.fetch_env!("AICHECKERHUMANIZER_API_KEY"))

      {:ok, %{"score" => score}} = AiCheckerHumanizer.detect(client, text)
      {:ok, %{"status" => "completed", "output" => output}} = AiCheckerHumanizer.humanize(client, text)

  ## Retries and idempotency

  `detect/3` and `humanize/3` always send an `Idempotency-Key` header. If you don't pass
  `:idempotency_key`, the client generates one. Within 24 hours, sending the same key with
  the same text and options returns the original detection or rewrite task without a
  second charge.

  The client retries a request up to `:max_retries` times (2 by default) after a
  connection failure other than a timeout, or after HTTP 409, 429, 500, 502, 503 or 504.
  It waits for `Retry-After` when the server sends one. It doesn't retry when that wait
  is longer than 10 seconds or isn't a number of seconds, or a 409 or 429 that comes
  without one.

  When the server may have accepted a request but the client couldn't read the answer
  (a timeout, a dropped connection, a 5xx, an unreadable 2xx response, `in_progress` or
  `rate_limited`), the error's `:idempotency_key` holds the key that was sent. Retry the
  same text and options with that key.
  """

  alias AiCheckerHumanizer.Error

  @default_base_url "https://aicheckerhumanizer.com/api/v1"
  @api_key_env "AICHECKERHUMANIZER_API_KEY"
  @version Mix.Project.config()[:version]

  # The synchronous detection route can run for up to 60 seconds.
  @default_receive_timeout 65_000
  @default_max_retries 2
  @max_retry_after_seconds 10

  @default_max_wait 120_000
  @default_poll_interval 3_000

  @terminal_statuses ~w(completed partial unchanged failed cancelled)
  @modes ~w(standard academic casual concise)
  @strengths ~w(light medium heavy)
  @idempotency_key_pattern ~r/\A[\x21-\x7e]{1,128}\z/

  @enforce_keys [:req, :base_url]
  @derive {Inspect, only: [:base_url]}
  defstruct [:req, :base_url]

  @typedoc "A configured API client. Build one with `new/1`."
  @type t :: %__MODULE__{req: Req.Request.t(), base_url: String.t()}

  @typedoc "Writing style for a rewrite."
  @type mode :: :standard | :academic | :casual | :concise

  @typedoc "How extensively to rewrite."
  @type strength :: :light | :medium | :heavy

  @doc """
  Builds a client.

  ## Options

    * `:api_key` - your API key (`ach_live_...`). Defaults to the
      `AICHECKERHUMANIZER_API_KEY` environment variable.
    * `:base_url` - defaults to `"#{@default_base_url}"`. Must be an HTTPS URL.
    * `:receive_timeout` - milliseconds to wait for response data. Defaults to
      `#{@default_receive_timeout}`, which covers the 60-second limit on detection. Like
      Req's option of the same name, it applies to each wait for data, not to the whole
      request. Connecting and waiting for a pooled connection have their own timeouts in
      Req and Finch.
    * `:max_retries` - automatic retries per request. Defaults to `#{@default_max_retries}`.
      Set to `0` to turn retries off.
    * `:req_options` - extra options passed to `Req.new/1`, for example
      `[plug: {Req.Test, MyStub}]` in tests. They can't change the base URL, the
      authorization or redirects, which stay off. `:aws_sigv4` isn't accepted.

  Raises `ArgumentError` when no API key is given or the base URL isn't HTTPS.
  """
  @spec new(keyword()) :: t()
  def new(opts \\ []) do
    opts =
      Keyword.validate!(opts, [
        :api_key,
        base_url: @default_base_url,
        receive_timeout: @default_receive_timeout,
        max_retries: @default_max_retries,
        req_options: []
      ])

    api_key = opts[:api_key] || System.get_env(@api_key_env)

    unless is_binary(api_key) and api_key != "" do
      raise ArgumentError, "pass :api_key or set #{@api_key_env}"
    end

    base_url = validate_base_url!(opts[:base_url])

    if Keyword.has_key?(opts[:req_options], :aws_sigv4) do
      raise ArgumentError, ":aws_sigv4 would replace the API key; it isn't supported"
    end

    unless is_integer(opts[:max_retries]) and opts[:max_retries] >= 0 do
      raise ArgumentError, ":max_retries must be a non-negative integer"
    end

    req =
      Req.new(
        receive_timeout: opts[:receive_timeout],
        retry: &retry/2,
        max_retries: opts[:max_retries],
        retry_log_level: false,
        user_agent: "ai_checker_humanizer-elixir/#{@version}"
      )
      |> Req.merge(opts[:req_options])
      # Applied last, over :req_options and Req's global defaults: the base URL and
      # bearer key can't be replaced, AWS signing (which would replace the
      # authorization header) is off, and so are redirects, because Req would repeat
      # a POST body to the redirect target.
      |> Req.merge(base_url: base_url, auth: {:bearer, api_key}, redirect: false, aws_sigv4: nil)
      # The legacy name takes precedence over :redirect in Req, so remove it.
      |> Req.Request.drop_options([:follow_redirects])

    %__MODULE__{req: req, base_url: base_url}
  end

  @doc """
  Checks text for AI writing.

  Accepts up to 10,000 words. On success the map has a 0–100 `"score"` (or `nil` with a
  `"reason"` when there is no verdict), a `"verdict"`, `"scoredWords"`,
  `"creditsCharged"`, `"creditsRemaining"` and, for English and Portuguese,
  per-sentence `"sentences"`. Detection costs 1 credit per scored word, only when there
  is a verdict.

  ## Options

    * `:idempotency_key` - 1–128 visible ASCII characters. Generated when omitted.
  """
  @spec detect(t(), String.t(), keyword()) :: {:ok, map()} | {:error, Error.t()}
  def detect(%__MODULE__{} = client, text, opts \\ []) when is_binary(text) do
    opts = Keyword.validate!(opts, [:idempotency_key])
    key = idempotency_key!(opts[:idempotency_key])

    case submit(client, "/detect", %{text: text}, key) do
      {:ok, %Req.Response{status: status, body: %{"score" => score} = body}}
      when status in 200..299 and (is_integer(score) or is_nil(score)) ->
        {:ok, body}

      other ->
        submit_error(other, key)
    end
  end

  @doc """
  Rewrites text and waits for the result.

  Accepts up to 3,000 words. Submits the text, then checks the task every few seconds
  until it reaches a final status or `:max_wait` runs out. Returns the task map, with
  `"status"` set to `"completed"`, `"partial"`, `"unchanged"`, `"failed"` or
  `"cancelled"`, the full rewritten text in `"output"` when there is one, and
  `"creditsCharged"`.

  A `"failed"` task is still `{:ok, task}`: read `"reason"`. With reason
  `"not_humanized"` no credits were charged. To try a failed or cancelled task again,
  submit without `:idempotency_key` or with a new one, because the old key returns the
  same task.

  Rewriting costs 5 credits per original word in each chunk rewritten successfully.
  Chunks under 10 words are billed as 10.

  ## Options

    * `:mode` - `:standard` (default), `:academic`, `:casual` or `:concise`.
    * `:strength` - `:light`, `:medium` (default) or `:heavy`.
    * `:idempotency_key` - 1–128 visible ASCII characters. Generated when omitted.
    * `:max_wait` - milliseconds to wait for the result once the server has accepted the
      rewrite. Defaults to `#{@default_max_wait}`. Status checks that are still running
      at the deadline are abandoned. With `0`, returns the accepted task right away;
      fetch it later with `get_humanize_result/2`. The submission doesn't count against
      `:max_wait`: it runs to completion, under the client's timeouts and `:max_retries`,
      so that you get the task ID.
    * `:poll_interval` - milliseconds between status checks. Defaults to
      `#{@default_poll_interval}`. A longer `Retry-After` from the server wins.

  Once the server has accepted the rewrite, every error carries the task ID in
  `:task_id`. If the task is still running when `:max_wait` runs out, the error code is
  `"wait_timeout"` and `:body` holds the last task status. The result can be fetched for
  about 70 minutes after submission.
  """
  @spec humanize(t(), String.t(), keyword()) :: {:ok, map()} | {:error, Error.t()}
  def humanize(%__MODULE__{} = client, text, opts \\ []) when is_binary(text) do
    opts =
      Keyword.validate!(opts, [
        :idempotency_key,
        mode: :standard,
        strength: :medium,
        max_wait: @default_max_wait,
        poll_interval: @default_poll_interval
      ])

    key = idempotency_key!(opts[:idempotency_key])
    mode = enum!(opts[:mode], @modes, :mode)
    strength = enum!(opts[:strength], @strengths, :strength)
    max_wait = non_negative!(opts[:max_wait], :max_wait)
    poll_interval = non_negative!(opts[:poll_interval], :poll_interval)

    body = %{text: text, mode: mode, strength: strength}

    case submit(client, "/humanize", body, key) do
      # Replaying a key whose result has expired answers 202 with the expiry error.
      {:ok, %Req.Response{status: status, body: %{"error" => "result_expired"}} = response}
      when status in 200..299 ->
        error = response_error(%{response | status: 410})
        {:error, %{error | task_id: error.body["taskId"]}}

      {:ok, %Req.Response{status: status, body: %{"taskId" => task_id} = task} = response}
      when status in 200..299 and is_binary(task_id) and task_id != "" ->
        if terminal?(task) or max_wait == 0 do
          {:ok, task}
        else
          state = %{
            client: client,
            key: key,
            deadline: now() + max_wait,
            poll_interval: poll_interval
          }

          poll(state, task, next_delay(state, retry_after(response)))
        end

      other ->
        submit_error(other, key)
    end
  end

  @doc """
  Fetches a rewrite task by its ID.

  Returns the task's `"status"` and, once it's finished, `"output"` and
  `"creditsCharged"`. Checking costs no credits. After the result expires (about
  70 minutes after submission), returns an error with code `"result_expired"` and
  status 410; its `:body` still has the task's final status and charge.
  """
  @spec get_humanize_result(t(), String.t()) :: {:ok, map()} | {:error, Error.t()}
  def get_humanize_result(%__MODULE__{} = client, task_id)
      when is_binary(task_id) and task_id != "" do
    case fetch_task(client, task_id, []) do
      {:ok, task, _retry_after} -> {:ok, task}
      {:error, error} -> {:error, %{error | task_id: task_id}}
    end
  end

  @doc """
  Returns the remaining credits.

  The map has `"creditsRemaining"` and `"batches"`, one per credit purchase or trial,
  each with `"kind"`, `"credits"`, `"remaining"` and `"expiresAt"`.
  """
  @spec balance(t()) :: {:ok, map()} | {:error, Error.t()}
  def balance(%__MODULE__{} = client) do
    case request(client, method: :get, url: "/balance") do
      {:ok, %Req.Response{status: status, body: %{"creditsRemaining" => credits} = body}}
      when status in 200..299 and is_integer(credits) ->
        {:ok, body}

      {:ok, %Req.Response{status: status} = response} when status in 200..299 ->
        {:error, invalid_response(response)}

      {:ok, response} ->
        {:error, response_error(response)}

      {:error, exception} ->
        {:error, exception_error(exception)}
    end
  end

  # Polling

  defp poll(state, task, delay) do
    remaining = state.deadline - now()

    if delay >= remaining do
      {:error, wait_timeout(state, task)}
    else
      Process.sleep(delay)

      case timed_fetch(state, task["taskId"]) do
        {:ok, next, retry_after} ->
          if terminal?(next),
            do: {:ok, next},
            else: poll(state, next, next_delay(state, retry_after))

        :deadline ->
          {:error, wait_timeout(state, task)}

        {:error, error} ->
          error = %{error | task_id: task["taskId"]}

          cond do
            error.code == "result_expired" ->
              {:error, error}

            not transient?(error) ->
              {:error, %{error | idempotency_key: state.key}}

            true ->
              delay = next_delay(state, error.retry_after)

              if delay >= state.deadline - now(),
                do: {:error, %{error | idempotency_key: state.key}},
                else: poll(state, task, delay)
          end
      end
    end
  end

  # Runs one status check in a separate, unlinked process so a slow response can't
  # hold the caller past the deadline and a crash in it can't take the caller down.
  # A small watcher kills the worker if the caller exits first. Req's own retries are
  # off so the check stays within the deadline.
  defp timed_fetch(state, task_id) do
    remaining = state.deadline - now()

    if remaining <= 0 do
      :deadline
    else
      caller = self()
      # Replies go to an alias, so a reply that arrives after we stop waiting is
      # dropped instead of sitting in the caller's mailbox.
      reply_to = :erlang.alias()
      callers = [caller | Process.get(:"$callers", [])]
      receive_timeout = min(remaining, state.client.req.options[:receive_timeout])
      options = [retry: false, receive_timeout: receive_timeout]

      {worker, monitor} =
        spawn_monitor(fn ->
          # Lets Req.Test stubs owned by the caller answer this process.
          Process.put(:"$callers", callers)
          send(reply_to, {reply_to, safe_fetch_task(state.client, task_id, options)})
        end)

      spawn(fn -> cancel_if_caller_exits(caller, worker) end)

      result =
        receive do
          {^reply_to, result} ->
            result

          {:DOWN, ^monitor, :process, ^worker, reason} ->
            {:error, exception_error({:client_failure, reason})}
        after
          remaining ->
            Process.exit(worker, :kill)
            :deadline
        end

      :erlang.unalias(reply_to)
      Process.demonitor(monitor, [:flush])

      receive do
        {^reply_to, _late} -> :ok
      after
        0 -> :ok
      end

      result
    end
  end

  defp cancel_if_caller_exits(caller, worker) do
    caller_ref = Process.monitor(caller)
    worker_ref = Process.monitor(worker)

    receive do
      {:DOWN, ^caller_ref, :process, _pid, _reason} -> Process.exit(worker, :kill)
      {:DOWN, ^worker_ref, :process, _pid, _reason} -> :ok
    end
  end

  defp safe_fetch_task(client, task_id, options) do
    fetch_task(client, task_id, options)
  rescue
    exception -> {:error, exception_error({:client_failure, exception})}
  catch
    kind, reason -> {:error, exception_error({:client_failure, {kind, reason}})}
  end

  defp next_delay(state, nil), do: state.poll_interval
  defp next_delay(state, seconds), do: max(seconds * 1000, state.poll_interval)

  defp wait_timeout(state, task) do
    %Error{
      code: "wait_timeout",
      message:
        "The rewrite is still running. Fetch it later with get_humanize_result/2 " <>
          "using task ID #{task["taskId"]}.",
      task_id: task["taskId"],
      idempotency_key: state.key,
      body: task
    }
  end

  defp fetch_task(client, task_id, options) do
    path = "/humanize/" <> URI.encode(task_id, &URI.char_unreserved?/1)

    case request(client, [method: :get, url: path] ++ options) do
      {:ok,
       %Req.Response{status: status, body: %{"taskId" => id, "status" => task_status} = body} =
           response}
      when status in 200..299 and is_binary(id) and is_binary(task_status) ->
        {:ok, body, retry_after(response)}

      {:ok, %Req.Response{status: status} = response} when status in 200..299 ->
        {:error, invalid_response(response)}

      {:ok, response} ->
        {:error, response_error(response)}

      {:error, exception} ->
        {:error, exception_error(exception)}
    end
  end

  defp terminal?(%{"status" => status}), do: status in @terminal_statuses
  defp terminal?(_task), do: false

  defp transient?(%Error{status: nil}), do: true
  defp transient?(%Error{status: 429}), do: true
  defp transient?(%Error{status: status}) when status >= 500, do: true
  defp transient?(%Error{code: "invalid_response"}), do: true
  defp transient?(%Error{}), do: false

  # Requests

  defp submit(client, path, body, key) do
    request(client,
      method: :post,
      url: path,
      json: body,
      headers: [{"idempotency-key", key}]
    )
  end

  defp request(client, options) do
    Req.request(client.req, options)
  rescue
    # Finch raises when no pooled connection frees up within :pool_timeout.
    exception in RuntimeError -> {:error, {:client_failure, exception}}
  catch
    :exit, reason -> {:error, {:client_failure, reason}}
  end

  defp submit_error({:ok, %Req.Response{status: status} = response}, key)
       when status in 200..299 do
    {:error, %{invalid_response(response) | idempotency_key: key}}
  end

  defp submit_error({:ok, %Req.Response{} = response}, key) do
    error = response_error(response)

    if error.status >= 500 or error.status == 429 or error.code == "in_progress" do
      {:error, %{error | idempotency_key: key}}
    else
      {:error, error}
    end
  end

  defp submit_error({:error, exception}, key) do
    {:error, %{exception_error(exception) | idempotency_key: key}}
  end

  # Req calls this after each attempt, before it decodes the body, so the decision uses
  # the status and Retry-After header only. The server sends Retry-After on every 409
  # and 429, and its 409s (in_progress, busy) are both worth retrying. Every POST
  # carries an Idempotency-Key, so repeating it can't charge twice.
  defp retry(_request, %Req.Response{status: status} = response)
       when status in [409, 429, 500, 502, 503, 504] do
    case {Req.Response.get_header(response, "retry-after"), retry_after_header(response)} do
      # No header: Req backs off exponentially. Only 5xx are retried this way.
      {[], nil} -> status >= 500
      # A date or malformed value isn't something this API sends; don't guess.
      {_header, nil} -> false
      {_header, seconds} when seconds <= @max_retry_after_seconds -> {:delay, seconds * 1000}
      {_header, _too_long} -> false
    end
  end

  defp retry(_request, %Req.Response{}), do: false

  # A timed-out detection has already used the server's whole time limit.
  defp retry(_request, %Req.TransportError{reason: :timeout}), do: false
  defp retry(_request, %Req.TransportError{}), do: true
  defp retry(_request, %Req.HTTPError{}), do: true
  defp retry(_request, _exception), do: false

  # Errors

  defp response_error(%Req.Response{status: status} = response) do
    body = if is_map(response.body), do: response.body, else: %{}

    message =
      case body["message"] do
        message when is_binary(message) and message != "" -> message
        _ -> "AI Checker Humanizer returned HTTP #{status}."
      end

    %Error{
      status: status,
      code: error_code(response) || "http_error",
      message: message,
      retry_after: retry_after(response),
      body: body
    }
  end

  defp invalid_response(%Req.Response{status: status}) do
    %Error{
      status: status,
      code: "invalid_response",
      message: "AI Checker Humanizer returned a response the client couldn't read."
    }
  end

  defp exception_error(%Req.TransportError{reason: :timeout}) do
    %Error{code: "timeout", message: "The request to AI Checker Humanizer timed out."}
  end

  defp exception_error(%module{} = exception)
       when module in [Req.TransportError, Req.HTTPError] do
    %Error{
      code: "transport_error",
      message: "The request to AI Checker Humanizer failed: " <> Exception.message(exception)
    }
  end

  # The failure reason can hold the request, including the API key and the text, so
  # it stays out of the message.
  defp exception_error({:client_failure, _reason}) do
    %Error{
      code: "transport_error",
      message: "The request to AI Checker Humanizer failed before a response arrived."
    }
  end

  defp exception_error(exception) do
    %Error{
      code: "invalid_response",
      message:
        "AI Checker Humanizer returned a response the client couldn't read: " <>
          Exception.message(exception)
    }
  end

  defp error_code(%Req.Response{body: %{"error" => code}}) when is_binary(code), do: code
  defp error_code(%Req.Response{}), do: nil

  defp retry_after(%Req.Response{body: %{"retryAfter" => seconds}})
       when is_integer(seconds) and seconds >= 0,
       do: seconds

  defp retry_after(%Req.Response{} = response), do: retry_after_header(response)

  defp retry_after_header(response) do
    with [value | _] <- Req.Response.get_header(response, "retry-after"),
         {seconds, ""} when seconds >= 0 <- Integer.parse(String.trim(value)) do
      seconds
    else
      _ -> nil
    end
  end

  # Validation

  defp validate_base_url!(url) when is_binary(url) do
    case URI.parse(url) do
      %URI{scheme: "https", host: host} when is_binary(host) and host != "" ->
        String.trim_trailing(url, "/")

      _ ->
        raise ArgumentError, ":base_url must be an absolute HTTPS URL, got: #{inspect(url)}"
    end
  end

  defp validate_base_url!(url) do
    raise ArgumentError, ":base_url must be an absolute HTTPS URL, got: #{inspect(url)}"
  end

  defp idempotency_key!(nil), do: generate_key()

  defp idempotency_key!(key) when is_binary(key) do
    if Regex.match?(@idempotency_key_pattern, key) do
      key
    else
      raise ArgumentError, ":idempotency_key must be 1–128 visible ASCII characters"
    end
  end

  defp idempotency_key!(key) do
    raise ArgumentError, ":idempotency_key must be a string, got: #{inspect(key)}"
  end

  # A random version 4 UUID.
  defp generate_key do
    <<a::48, _::4, b::12, _::2, c::62>> = :crypto.strong_rand_bytes(16)
    <<u0::32, u1::16, u2::16, u3::16, u4::48>> = <<a::48, 4::4, b::12, 2::2, c::62>>

    [<<u0::32>>, <<u1::16>>, <<u2::16>>, <<u3::16>>, <<u4::48>>]
    |> Enum.map_join("-", &Base.encode16(&1, case: :lower))
  end

  defp enum!(value, allowed, name) when is_atom(value) and not is_nil(value) do
    enum!(Atom.to_string(value), allowed, name)
  end

  defp enum!(value, allowed, name) when is_binary(value) do
    if value in allowed do
      value
    else
      raise ArgumentError, "#{inspect(name)} must be one of #{Enum.join(allowed, ", ")}"
    end
  end

  defp enum!(value, _allowed, name) do
    raise ArgumentError, "#{inspect(name)} must be an atom or string, got: #{inspect(value)}"
  end

  defp non_negative!(value, _name) when is_integer(value) and value >= 0, do: value

  defp non_negative!(value, name) do
    raise ArgumentError,
          "#{inspect(name)} must be a non-negative integer, got: #{inspect(value)}"
  end

  defp now, do: System.monotonic_time(:millisecond)
end
