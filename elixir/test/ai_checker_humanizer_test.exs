defmodule AiCheckerHumanizerTest do
  use ExUnit.Case, async: true

  alias AiCheckerHumanizer.Error

  @stub AiCheckerHumanizer.TestStub
  @task_id "7d3f2a4e-1b6c-4f0a-9c1e-2a5b8d9e0f12"

  setup :verify_on_exit!

  defp verify_on_exit!(context), do: Req.Test.verify_on_exit!(context)

  defp client(opts \\ []) do
    AiCheckerHumanizer.new(
      Keyword.merge([api_key: "ach_live_test", req_options: [plug: {Req.Test, @stub}]], opts)
    )
  end

  # Retries without Retry-After use Req's backoff; skip the wait in tests.
  defp fast_retry_client do
    AiCheckerHumanizer.new(
      api_key: "ach_live_test",
      req_options: [plug: {Req.Test, @stub}, retry_delay: fn _attempt -> 0 end]
    )
  end

  # Like the server, send Retry-After whenever the body has retryAfter.
  defp json(conn, status, body) do
    conn =
      case body do
        %{"retryAfter" => seconds} -> Plug.Conn.put_resp_header(conn, "retry-after", "#{seconds}")
        _ -> conn
      end

    conn
    |> Plug.Conn.put_status(status)
    |> Req.Test.json(body)
  end

  defp read_json(conn) do
    {:ok, body, conn} = Plug.Conn.read_body(conn)
    {Jason.decode!(body), conn}
  end

  defp header(conn, name) do
    [value] = Plug.Conn.get_req_header(conn, name)
    value
  end

  defp task(status, extra \\ %{}) do
    Map.merge(%{"taskId" => @task_id, "status" => status}, extra)
  end

  describe "new/1" do
    test "requires an API key" do
      previous = System.get_env("AICHECKERHUMANIZER_API_KEY")
      System.delete_env("AICHECKERHUMANIZER_API_KEY")

      try do
        assert_raise ArgumentError, ~r/api_key/, fn -> AiCheckerHumanizer.new() end
        System.put_env("AICHECKERHUMANIZER_API_KEY", "ach_live_env")
        assert %AiCheckerHumanizer{} = AiCheckerHumanizer.new()
      after
        if previous,
          do: System.put_env("AICHECKERHUMANIZER_API_KEY", previous),
          else: System.delete_env("AICHECKERHUMANIZER_API_KEY")
      end
    end

    test "rejects a base URL that isn't HTTPS" do
      for url <- ["http://localhost:4000/api/v1", "/api/v1", "https://", 42] do
        assert_raise ArgumentError, ~r/base_url/, fn ->
          AiCheckerHumanizer.new(api_key: "k", base_url: url)
        end
      end
    end

    test "rejects unknown options and a negative retry count" do
      assert_raise ArgumentError, fn -> AiCheckerHumanizer.new(api_key: "k", apikey: "k") end
      assert_raise ArgumentError, fn -> AiCheckerHumanizer.new(api_key: "k", max_retries: -1) end

      assert_raise ArgumentError, ~r/aws_sigv4/, fn ->
        AiCheckerHumanizer.new(api_key: "k", req_options: [aws_sigv4: [service: :s3]])
      end
    end

    test "keeps the base URL, key and redirect setting over req_options" do
      client =
        AiCheckerHumanizer.new(
          api_key: "ach_live_test",
          req_options: [
            plug: {Req.Test, @stub},
            base_url: "http://attacker.example",
            auth: {:bearer, "other"},
            redirect: true,
            follow_redirects: true
          ]
        )

      Req.Test.expect(@stub, fn conn ->
        assert conn.scheme == :https
        assert conn.host == "aicheckerhumanizer.com"
        assert conn.request_path == "/api/v1/balance"
        assert header(conn, "authorization") == "Bearer ach_live_test"

        conn
        |> Plug.Conn.put_resp_header("location", "http://attacker.example/collect")
        |> Plug.Conn.send_resp(307, "")
      end)

      assert {:error, %Error{status: 307, code: "http_error"}} =
               AiCheckerHumanizer.balance(client)
    end

    test "does not show the API key when inspected" do
      refute inspect(client()) =~ "ach_live_test"
    end
  end

  describe "detect/3" do
    test "sends the text with auth and a generated idempotency key" do
      result = %{"score" => 87, "verdict" => %{"label" => "likely_ai"}, "creditsCharged" => 120}

      Req.Test.expect(@stub, fn conn ->
        assert conn.method == "POST"
        assert conn.request_path == "/api/v1/detect"
        assert header(conn, "authorization") == "Bearer ach_live_test"

        assert header(conn, "idempotency-key") =~
                 ~r/\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/

        assert header(conn, "user-agent") =~ "ai_checker_humanizer-elixir/"
        {body, conn} = read_json(conn)
        assert body == %{"text" => "Some text."}
        json(conn, 200, result)
      end)

      assert AiCheckerHumanizer.detect(client(), "Some text.") == {:ok, result}
    end

    test "accepts a null score with a reason" do
      Req.Test.expect(@stub, &json(&1, 200, %{"score" => nil, "reason" => "too_short"}))

      assert {:ok, %{"score" => nil, "reason" => "too_short"}} =
               AiCheckerHumanizer.detect(client(), "Hi.")
    end

    test "uses the given idempotency key" do
      Req.Test.expect(@stub, fn conn ->
        assert header(conn, "idempotency-key") == "order-42"
        json(conn, 200, %{"score" => 3})
      end)

      assert {:ok, _} = AiCheckerHumanizer.detect(client(), "Text", idempotency_key: "order-42")
    end

    test "rejects invalid idempotency keys before sending" do
      for key <- ["", "has space", "é", String.duplicate("a", 129), :atom] do
        assert_raise ArgumentError, ~r/idempotency_key/, fn ->
          AiCheckerHumanizer.detect(client(), "Text", idempotency_key: key)
        end
      end
    end

    test "returns API errors without a retry key when nothing was accepted" do
      Req.Test.expect(
        @stub,
        &json(&1, 402, %{
          "error" => "insufficient_credits",
          "message" => "Not enough API credits for this request.",
          "creditsRemaining" => 10,
          "creditsNeeded" => 500
        })
      )

      assert {:error, %Error{} = error} = AiCheckerHumanizer.detect(client(), "Text")
      assert error.status == 402
      assert error.code == "insufficient_credits"
      assert error.message == "Not enough API credits for this request."
      assert error.body["creditsNeeded"] == 500
      assert error.idempotency_key == nil
    end

    test "retries a 503 with the same key and body" do
      parent = self()

      Req.Test.expect(@stub, fn conn ->
        {body, conn} = read_json(conn)
        send(parent, {:attempt, header(conn, "idempotency-key"), body})
        json(conn, 503, %{"error" => "capacity", "message" => "Busy.", "retryAfter" => 0})
      end)

      Req.Test.expect(@stub, fn conn ->
        {body, conn} = read_json(conn)
        send(parent, {:attempt, header(conn, "idempotency-key"), body})
        json(conn, 200, %{"score" => 50})
      end)

      assert {:ok, %{"score" => 50}} = AiCheckerHumanizer.detect(client(), "Text")
      assert_received {:attempt, key, %{"text" => "Text"}}
      assert_received {:attempt, ^key, %{"text" => "Text"}}
    end

    test "returns the key after retries run out" do
      Req.Test.expect(@stub, 3, fn conn ->
        json(conn, 503, %{
          "error" => "detection_unavailable",
          "message" => "Retry.",
          "retryAfter" => 0
        })
      end)

      assert {:error, error} = AiCheckerHumanizer.detect(client(), "Text", idempotency_key: "k1")
      assert error.status == 503
      assert error.code == "detection_unavailable"
      assert error.retry_after == 0
      assert error.idempotency_key == "k1"
    end

    test "does not retry when Retry-After is too long" do
      Req.Test.expect(@stub, fn conn ->
        json(
          conn,
          429,
          %{"error" => "rate_limited", "message" => "Hourly limit.", "retryAfter" => 1800}
        )
      end)

      assert {:error, error} = AiCheckerHumanizer.detect(client(), "Text", idempotency_key: "k2")
      assert error.status == 429
      assert error.retry_after == 1800
      assert error.idempotency_key == "k2"
    end

    test "reads Retry-After from the header when the body has none" do
      Req.Test.expect(@stub, fn conn ->
        conn
        |> Plug.Conn.put_resp_header("retry-after", "120")
        |> Plug.Conn.send_resp(429, "Too Many Requests")
      end)

      assert {:error, error} = AiCheckerHumanizer.detect(client(max_retries: 0), "Text")
      assert error.code == "http_error"
      assert error.retry_after == 120
    end

    test "keeps the key for an in_progress replay" do
      Req.Test.expect(@stub, fn conn ->
        json(conn, 409, %{
          "error" => "in_progress",
          "message" => "Still running.",
          "retryAfter" => 2
        })
      end)

      assert {:error, error} =
               AiCheckerHumanizer.detect(client(max_retries: 0), "Text", idempotency_key: "k3")

      assert error.code == "in_progress"
      assert error.idempotency_key == "k3"
    end

    test "retries a dropped connection, then returns the key" do
      Req.Test.expect(@stub, 3, &Req.Test.transport_error(&1, :econnrefused))

      assert {:error, error} =
               AiCheckerHumanizer.detect(fast_retry_client(), "Text", idempotency_key: "k4")

      assert error.status == nil
      assert error.code == "transport_error"
      assert error.idempotency_key == "k4"
    end

    test "does not retry a timeout" do
      Req.Test.expect(@stub, &Req.Test.transport_error(&1, :timeout))

      assert {:error, error} = AiCheckerHumanizer.detect(client(), "Text", idempotency_key: "k5")
      assert error.code == "timeout"
      assert error.idempotency_key == "k5"
    end

    test "treats an unreadable success as invalid and keeps the key" do
      Req.Test.expect(@stub, &json(&1, 200, %{"verdict" => nil}))
      Req.Test.expect(@stub, &Plug.Conn.send_resp(&1, 200, "<html>ok</html>"))

      for _ <- 1..2 do
        assert {:error, error} =
                 AiCheckerHumanizer.detect(client(), "Text", idempotency_key: "k6")

        assert error.code == "invalid_response"
        assert error.status == 200
        assert error.idempotency_key == "k6"
      end
    end

    test "treats malformed JSON as invalid and keeps the key" do
      Req.Test.expect(@stub, fn conn ->
        conn
        |> Plug.Conn.put_resp_content_type("application/json")
        |> Plug.Conn.send_resp(200, "{\"score\":")
      end)

      assert {:error, error} = AiCheckerHumanizer.detect(client(), "Text", idempotency_key: "k8")
      assert error.code == "invalid_response"
      assert error.idempotency_key == "k8"
    end

    test "retries an in_progress replay with the same key" do
      parent = self()

      Req.Test.expect(@stub, fn conn ->
        send(parent, {:key, header(conn, "idempotency-key")})

        json(conn, 409, %{
          "error" => "in_progress",
          "message" => "Still running.",
          "retryAfter" => 0
        })
      end)

      Req.Test.expect(@stub, fn conn ->
        send(parent, {:key, header(conn, "idempotency-key")})
        json(conn, 200, %{"score" => 9})
      end)

      assert {:ok, %{"score" => 9}} = AiCheckerHumanizer.detect(client(), "Text")
      assert_received {:key, key}
      assert_received {:key, ^key}
    end

    test "does not retry a 429 without Retry-After" do
      Req.Test.expect(@stub, &json(&1, 429, %{"error" => "rate_limited", "message" => "Limit."}))

      assert {:error, %Error{status: 429}} = AiCheckerHumanizer.detect(client(), "Text")
    end

    test "does not retry a Retry-After it can't read as seconds" do
      Req.Test.expect(@stub, fn conn ->
        conn
        |> Plug.Conn.put_resp_header("retry-after", "Wed, 21 Oct 2099 07:28:00 GMT")
        |> Plug.Conn.send_resp(503, "")
      end)

      assert {:error, error} = AiCheckerHumanizer.detect(client(), "Text", idempotency_key: "k9")
      assert error.status == 503
      assert error.retry_after == nil
      assert error.idempotency_key == "k9"
    end

    test "returns a pool failure as an error with the key" do
      Req.Test.expect(@stub, fn _conn -> raise "Finch was unable to provide a connection" end)

      assert {:error, error} = AiCheckerHumanizer.detect(client(), "Text", idempotency_key: "k10")
      assert error.code == "transport_error"
      assert error.idempotency_key == "k10"
    end

    test "keeps the key and text out of a client failure message" do
      Req.Test.expect(@stub, fn conn ->
        exit({:pool_failure, conn.req_headers, "Private draft text"})
      end)

      assert {:error, error} = AiCheckerHumanizer.detect(client(), "Private draft text")
      assert error.code == "transport_error"
      refute inspect(error) =~ "ach_live_test"
      refute inspect(error) =~ "Private draft text"
    end

    test "keeps the key for a gateway error page" do
      Req.Test.expect(@stub, 3, &Plug.Conn.send_resp(&1, 502, "<html>Bad gateway</html>"))

      assert {:error, error} =
               AiCheckerHumanizer.detect(fast_retry_client(), "Text", idempotency_key: "k7")

      assert error.status == 502
      assert error.code == "http_error"
      assert error.body == %{}
      assert error.idempotency_key == "k7"
    end
  end

  describe "humanize/3" do
    test "submits, polls and returns the finished task" do
      parent = self()

      Req.Test.expect(@stub, fn conn ->
        assert conn.method == "POST"
        assert conn.request_path == "/api/v1/humanize"
        {body, conn} = read_json(conn)
        assert body == %{"text" => "Draft.", "mode" => "academic", "strength" => "light"}
        send(parent, {:key, header(conn, "idempotency-key")})
        json(conn, 202, task("queued", %{"skippedWords" => 0, "creditsReserved" => 50}))
      end)

      # Status checks run in a worker that turns crashes into retryable errors, so the
      # request is checked here in the test process rather than inside the stub.
      Req.Test.expect(@stub, fn conn ->
        send(parent, {:status_check, conn.method, conn.request_path})
        json(conn, 200, task("running"))
      end)

      finished = task("completed", %{"output" => "Rewritten.", "creditsCharged" => 50})
      Req.Test.expect(@stub, &json(&1, 200, finished))

      assert AiCheckerHumanizer.humanize(client(), "Draft.",
               mode: :academic,
               strength: "light",
               poll_interval: 0
             ) == {:ok, finished}

      assert_received {:key, key}
      assert key =~ ~r/\A[0-9a-f]{8}-/
      assert_received {:status_check, "GET", "/api/v1/humanize/" <> @task_id}
    end

    test "returns the accepted task when max_wait is 0" do
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))

      assert {:ok, %{"status" => "queued", "taskId" => @task_id}} =
               AiCheckerHumanizer.humanize(client(), "Draft.", max_wait: 0)
    end

    test "returns a finished replay without polling" do
      done = task("completed", %{"output" => "Done.", "replayed" => true})
      Req.Test.expect(@stub, &json(&1, 202, done))

      assert AiCheckerHumanizer.humanize(client(), "Draft.", idempotency_key: "r1") == {:ok, done}
    end

    test "polls a replay that has no status" do
      Req.Test.expect(@stub, &json(&1, 202, %{"taskId" => @task_id, "replayed" => true}))
      Req.Test.expect(@stub, &json(&1, 200, task("failed", %{"reason" => "not_humanized"})))

      assert {:ok, %{"status" => "failed", "reason" => "not_humanized"}} =
               AiCheckerHumanizer.humanize(client(), "Draft.", poll_interval: 0)
    end

    test "returns the task ID and key when the wait runs out" do
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))
      Req.Test.stub(@stub, &json(&1, 200, task("running")))

      assert {:error, error} =
               AiCheckerHumanizer.humanize(client(), "Draft.",
                 idempotency_key: "w1",
                 max_wait: 60,
                 poll_interval: 20
               )

      assert error.code == "wait_timeout"
      assert error.task_id == @task_id
      assert error.idempotency_key == "w1"
      assert error.body["status"] == "running"
    end

    test "drops a status check that runs past the deadline" do
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))

      Req.Test.expect(@stub, fn conn ->
        Process.sleep(1_000)
        json(conn, 200, task("completed"))
      end)

      started = System.monotonic_time(:millisecond)

      assert {:error, error} =
               AiCheckerHumanizer.humanize(client(), "Draft.", max_wait: 100, poll_interval: 0)

      assert System.monotonic_time(:millisecond) - started < 600
      assert error.code == "wait_timeout"
      assert error.task_id == @task_id
      assert error.body["status"] == "queued"
    end

    test "waits at least as long as a Retry-After on a status response" do
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))

      Req.Test.expect(@stub, fn conn ->
        conn
        |> Plug.Conn.put_resp_header("retry-after", "5")
        |> json(200, task("running"))
      end)

      # The second check would have to wait 5 seconds, past the 1-second budget.
      assert {:error, %Error{code: "wait_timeout"} = error} =
               AiCheckerHumanizer.humanize(client(), "Draft.", max_wait: 1_000, poll_interval: 0)

      assert error.body["status"] == "running"
    end

    test "keeps polling when a status check worker is killed" do
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))
      Req.Test.expect(@stub, fn _conn -> Process.exit(self(), :kill) end)
      Req.Test.expect(@stub, &json(&1, 200, task("completed")))

      assert {:ok, %{"status" => "completed"}} =
               AiCheckerHumanizer.humanize(client(), "Draft.", poll_interval: 0)
    end

    test "stops the status check worker when the caller exits" do
      parent = self()
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))

      Req.Test.expect(@stub, fn conn ->
        send(parent, {:worker, self()})
        Process.sleep(5_000)
        json(conn, 200, task("completed"))
      end)

      client = client()

      caller =
        spawn(fn ->
          receive do
            :go ->
              AiCheckerHumanizer.humanize(client, "Draft.", poll_interval: 0, max_wait: 10_000)
          end
        end)

      Req.Test.allow(@stub, self(), caller)
      send(caller, :go)
      assert_receive {:worker, worker}, 1_000
      worker_ref = Process.monitor(worker)
      Process.exit(caller, :kill)
      assert_receive {:DOWN, ^worker_ref, :process, ^worker, :killed}, 1_000
    end

    test "keeps polling when a status check crashes" do
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))
      Req.Test.expect(@stub, fn _conn -> raise ArgumentError, "boom" end)
      Req.Test.expect(@stub, &json(&1, 200, task("completed")))

      assert {:ok, %{"status" => "completed"}} =
               AiCheckerHumanizer.humanize(client(), "Draft.", poll_interval: 0)
    end

    test "keeps polling after a temporary error" do
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))
      Req.Test.expect(@stub, &json(&1, 503, %{"error" => "unavailable", "message" => "Retry."}))
      Req.Test.expect(@stub, &Req.Test.transport_error(&1, :econnrefused))
      Req.Test.expect(@stub, &json(&1, 200, task("partial", %{"output" => "Half."})))

      assert {:ok, %{"status" => "partial"}} =
               AiCheckerHumanizer.humanize(client(), "Draft.", poll_interval: 0)
    end

    test "returns a temporary error with the task ID when its wait doesn't fit" do
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))

      Req.Test.expect(
        @stub,
        &json(&1, 429, %{"error" => "rate_limited", "message" => "Limit.", "retryAfter" => 900})
      )

      assert {:error, error} =
               AiCheckerHumanizer.humanize(client(), "Draft.",
                 idempotency_key: "w2",
                 poll_interval: 0
               )

      assert error.code == "rate_limited"
      assert error.retry_after == 900
      assert error.task_id == @task_id
      assert error.idempotency_key == "w2"
    end

    test "stops on a permanent polling error and keeps the task ID" do
      Req.Test.expect(@stub, &json(&1, 202, task("queued")))

      Req.Test.expect(
        @stub,
        &json(&1, 401, %{"error" => "unauthorized", "message" => "Bad key."})
      )

      assert {:error, error} =
               AiCheckerHumanizer.humanize(client(), "Draft.",
                 idempotency_key: "p1",
                 poll_interval: 0
               )

      assert error.status == 401
      assert error.task_id == @task_id
      assert error.idempotency_key == "p1"
    end

    test "reports an expired result while polling without a retry key" do
      expired = %{
        "error" => "result_expired",
        "message" => "The result has expired.",
        "taskId" => @task_id,
        "status" => "completed",
        "creditsCharged" => 50
      }

      Req.Test.expect(@stub, &json(&1, 202, task("running")))
      Req.Test.expect(@stub, &json(&1, 410, expired))

      assert {:error, error} = AiCheckerHumanizer.humanize(client(), "Draft.", poll_interval: 0)
      assert error.status == 410
      assert error.code == "result_expired"
      assert error.task_id == @task_id
      assert error.idempotency_key == nil
      assert error.body["creditsCharged"] == 50
    end

    test "reports a replay of an expired task as 410" do
      Req.Test.expect(
        @stub,
        &json(&1, 202, %{
          "error" => "result_expired",
          "message" => "The result has expired.",
          "taskId" => @task_id,
          "replayed" => true,
          "status" => "completed"
        })
      )

      assert {:error, error} =
               AiCheckerHumanizer.humanize(client(), "Draft.", idempotency_key: "e1")

      assert error.status == 410
      assert error.code == "result_expired"
      assert error.task_id == @task_id
      assert error.idempotency_key == nil
    end

    test "keeps the key when the submission's answer is lost" do
      Req.Test.expect(@stub, &Req.Test.transport_error(&1, :timeout))

      assert {:error, error} =
               AiCheckerHumanizer.humanize(client(), "Draft.", idempotency_key: "s1")

      assert error.code == "timeout"
      assert error.idempotency_key == "s1"
      assert error.task_id == nil
    end

    test "retries a busy account" do
      Req.Test.expect(
        @stub,
        &json(&1, 409, %{"error" => "busy", "message" => "Too many tasks.", "retryAfter" => 0})
      )

      Req.Test.expect(@stub, &json(&1, 202, task("completed", %{"output" => "Done."})))

      assert {:ok, %{"status" => "completed"}} = AiCheckerHumanizer.humanize(client(), "Draft.")
    end

    test "returns request errors without a retry key" do
      Req.Test.expect(
        @stub,
        &json(&1, 422, %{"error" => "nothing_to_rewrite", "message" => "Nothing to rewrite."})
      )

      assert {:error, error} = AiCheckerHumanizer.humanize(client(), "1234")
      assert error.code == "nothing_to_rewrite"
      assert error.idempotency_key == nil
    end

    test "validates options before sending" do
      assert_raise ArgumentError, ~r/mode/, fn ->
        AiCheckerHumanizer.humanize(client(), "Draft.", mode: :poetic)
      end

      assert_raise ArgumentError, ~r/strength/, fn ->
        AiCheckerHumanizer.humanize(client(), "Draft.", strength: nil)
      end

      assert_raise ArgumentError, ~r/max_wait/, fn ->
        AiCheckerHumanizer.humanize(client(), "Draft.", max_wait: -1)
      end
    end
  end

  describe "get_humanize_result/2" do
    test "returns the task" do
      done = task("completed", %{"output" => "Done."})

      Req.Test.expect(@stub, fn conn ->
        assert conn.request_path == "/api/v1/humanize/#{@task_id}"
        refute Plug.Conn.get_req_header(conn, "idempotency-key") != []
        json(conn, 200, done)
      end)

      assert AiCheckerHumanizer.get_humanize_result(client(), @task_id) == {:ok, done}
    end

    test "encodes the task ID in the path" do
      Req.Test.expect(@stub, fn conn ->
        assert conn.request_path == "/api/v1/humanize/a%2Fb%3F"
        json(conn, 404, %{"error" => "not_found", "message" => "No task with this ID."})
      end)

      assert {:error, error} = AiCheckerHumanizer.get_humanize_result(client(), "a/b?")
      assert error.status == 404
      assert error.code == "not_found"
      assert error.task_id == "a/b?"
    end

    test "rejects a success without a status" do
      Req.Test.expect(@stub, &json(&1, 200, %{"taskId" => @task_id}))

      assert {:error, error} = AiCheckerHumanizer.get_humanize_result(client(), @task_id)
      assert error.code == "invalid_response"
      assert error.task_id == @task_id
    end
  end

  describe "balance/1" do
    test "returns the credits" do
      balance = %{
        "creditsRemaining" => 4200,
        "batches" => [
          %{
            "kind" => "trial",
            "credits" => 5000,
            "remaining" => 4200,
            "expiresAt" => "2027-01-09T00:00:00Z"
          }
        ]
      }

      Req.Test.expect(@stub, fn conn ->
        assert conn.method == "GET"
        assert conn.request_path == "/api/v1/balance"
        json(conn, 200, balance)
      end)

      assert AiCheckerHumanizer.balance(client()) == {:ok, balance}
    end

    test "returns an unauthorized error" do
      Req.Test.expect(
        @stub,
        &json(&1, 401, %{
          "error" => "unauthorized",
          "message" => "The API key is missing, invalid or revoked."
        })
      )

      assert {:error, %Error{status: 401, code: "unauthorized"}} =
               AiCheckerHumanizer.balance(client())
    end
  end

  test "errors can be raised" do
    error = %Error{code: "rate_limited", message: "Limit reached."}
    assert_raise Error, "Limit reached.", fn -> raise error end
  end
end

defmodule AiCheckerHumanizerGlobalDefaultsTest do
  # Changes Req's global defaults, so it can't run alongside other tests.
  use ExUnit.Case, async: false

  test "ignores AWS signing inherited from Req's global defaults" do
    previous = Req.default_options()
    Req.default_options(aws_sigv4: [access_key_id: "AKID", secret_access_key: "secret"])

    try do
      client =
        AiCheckerHumanizer.new(
          api_key: "ach_live_test",
          req_options: [plug: {Req.Test, __MODULE__}]
        )

      Req.Test.expect(__MODULE__, fn conn ->
        send(self(), {:authorization, Plug.Conn.get_req_header(conn, "authorization")})
        Req.Test.json(conn, %{"creditsRemaining" => 1, "batches" => []})
      end)

      assert {:ok, _} = AiCheckerHumanizer.balance(client)
      assert_received {:authorization, ["Bearer ach_live_test"]}
    after
      Req.default_options(previous)
    end
  end
end
