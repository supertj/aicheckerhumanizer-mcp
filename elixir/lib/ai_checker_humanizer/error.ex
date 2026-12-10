defmodule AiCheckerHumanizer.Error do
  @moduledoc """
  An error returned by the API or raised while talking to it.

  Every function in `AiCheckerHumanizer` returns `{:error, %AiCheckerHumanizer.Error{}}`
  on failure. The fields are:

    * `:status` - the HTTP status, or `nil` when no response arrived
      (connection failure, timeout) or the error happened while waiting for a rewrite.
    * `:code` - the API's machine-readable `error` value, such as `"insufficient_credits"`,
      `"rate_limited"` or `"result_expired"`. The client adds its own codes:
      `"timeout"`, `"transport_error"`, `"invalid_response"`, `"http_error"` (an error
      response without a JSON body) and `"wait_timeout"` (a rewrite still running when
      `:max_wait` ran out).
    * `:message` - a human-readable explanation.
    * `:retry_after` - seconds to wait before retrying, from the `retryAfter` field or the
      `Retry-After` header.
    * `:idempotency_key` - set when the server may have accepted the request. Send the same
      text and options again with this key to get the original result or task without a
      second charge.
    * `:task_id` - set for errors that happen after a rewrite was accepted. Pass it to
      `AiCheckerHumanizer.get_humanize_result/2`.
    * `:body` - the decoded JSON error body, or `%{}`. On `"result_expired"` it holds the
      task's final `status`, `creditsCharged` and `expiredAt`.
  """

  @type t :: %__MODULE__{
          status: non_neg_integer() | nil,
          code: String.t(),
          message: String.t(),
          retry_after: non_neg_integer() | nil,
          idempotency_key: String.t() | nil,
          task_id: String.t() | nil,
          body: map()
        }

  defexception [
    :status,
    :code,
    :message,
    :retry_after,
    :idempotency_key,
    :task_id,
    body: %{}
  ]
end
