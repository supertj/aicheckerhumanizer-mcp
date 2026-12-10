# AI Checker Humanizer

Check text for AI writing and rewrite it in a Dify workflow, chatflow or agent. The plugin calls the AI Checker Humanizer REST API with your API key.

- Source: https://github.com/supertj/aicheckerhumanizer-mcp/tree/main/dify
- Contact: support@aicheckerhumanizer.com

## Tools

| Tool | Input | Output |
| --- | --- | --- |
| Detect AI Text (`detect_ai_text`) | `text`, up to 10,000 words. Optional `idempotency_key`. | A 0–100 score for the whole text (higher means more likely AI) and a verdict: `likely_ai`, `mixed` or `likely_human`. English and Portuguese results can also give each sentence a score and a color: `ai`, `suspicious`, `human`, `unscored` or `unsupported`. Spanish and French get a whole-text score and verdict, without sentence scores. |
| Humanize Text (`humanize_text`) | `text`, up to 3,000 words. Optional `mode` (`standard`, `academic`, `casual`, `concise`; default `standard`), `strength` (`light`, `medium`, `heavy`; default `medium`) and `idempotency_key`. | The rewritten text, or a task ID if the rewrite is still running after about 90 seconds. |
| Get Humanize Result (`get_humanize_result`) | `task_id` from Humanize Text. | The task status and the rewritten text once it's ready. Results can be fetched for about 70 minutes after submission. |

## Setup

1. Create an API key. Sign in to AI Checker Humanizer and add a key in the API section of your account page. The authorization dialog in Dify links to that page. Your first key comes with 5,000 trial credits for 30 days; the trial needs a verified, non-disposable email address and is given once per account and email address. Prices and limits for each endpoint are on the [AI humanizer API](https://aicheckerhumanizer.com/ai-humanizer-api) and [AI detector API](https://aicheckerhumanizer.com/ai-detector-api) pages.
2. In Dify, install AI Checker Humanizer from the Marketplace. To run your own build instead, run `dify plugin package ./dify` with the Dify plugin CLI from the repository root, and upload the resulting `.difypkg` file on the Plugins page with **Install plugin > Local Package File**. A self-hosted Dify accepts an unsigned package only when the plugin daemon's `FORCE_VERIFYING_SIGNATURE` is `false`. Open the plugin's authorization settings and paste the key into **API Key**. Dify checks the key when you save it. The check is a balance lookup and uses no credits.
3. Add the tools to a workflow node or an agent.

## Usage

Each tool returns the API's JSON response in `json` and a plain-text result in `text`. It also sets these variables for later workflow nodes:

- Detect AI Text: `has_verdict` (1 or 0), and `score` when the API returns one. `text` is a one-line summary such as `AI score 87/100. Verdict: likely_ai.`
- Humanize Text and Get Humanize Result: `output` (the full rewritten text, empty until it's ready), `status` and `task_id`. `text` is the rewritten text when there is one. If Humanize Text can't check the task's status before it returns, the JSON has `lookupError` and the task ID is still set.

A typical workflow runs Detect AI Text, checks that `has_verdict` is 1 with an IF/ELSE node, then compares `score` and sends high-scoring text to Humanize Text. An agent can use all three tools; when Humanize Text hands back a task ID, the agent can pass it to Get Humanize Result.

### Detection

A verdict needs at least 150 English words, or 200 Spanish, Portuguese or French words. Without a verdict, `reason` in the JSON says why: `too_short`, `too_many_unscored` or `no_language_long_enough`. When the text mixes languages, a language with at least 80% of the scored words and enough words of its own gets the only verdict (`verdict.basis` is `dominant_language`). Otherwise each language with enough words gets its own label in `verdict.parts` (`per_language`).

### Rewriting

| Status | Meaning |
| --- | --- |
| `queued`, `running` | Still working. Pass `task_id` to Get Humanize Result. |
| `completed` | At least one chunk was rewritten. `output` has the full text. |
| `partial` | Some chunks were rewritten and some failed. `output` has the full text. |
| `unchanged` | The text was left unchanged. |
| `failed` | No rewrite was returned and no credits were used. `reason` is `not_humanized`, `queue_timeout`, `unavailable` or `cancelled`. |
| `cancelled` | The task was cancelled before it started because the purchase behind its credits was reversed. No credits were used. |

If every paragraph to rewrite is in English and the input has at least 150 English words that make up at least 80% of all words, `mode` controls the rewrite and `strength` has no effect. The API then returns a rewrite only if its detector rates the full text likely human; otherwise the task ends as `failed` with reason `not_humanized`.

`skippedWords` in the JSON counts words left unchanged because the selected mode doesn't support their language.

## Credits

Detection costs one credit per scored word, and only when there's a verdict. Each rewritten chunk costs five credits per word in the original chunk, with a minimum of ten billable words per chunk. Failed rewrites, result lookups and the key check are free. Credits come from your account's API balance.

## Errors and retries

A failed call stops the tool with a message that includes the API's error code and HTTP status, for example when credits run out (HTTP 402) or the hourly limit is reached (HTTP 429, with `retryAfter` in seconds).

If a Detect AI Text or Humanize Text call fails after the request may have reached the API, such as a network error or a server error, the message includes an `idempotency_key`. Retry within 24 hours with the same text, the same options and that key, and the same work won't use credits twice: a repeated check returns the saved result, and a repeated rewrite returns the original task. When `idempotency_key` is empty, every call uses a new key, so a retry of the same call is a new request and can use credits again.

If you turn on **Retry on failure** for a Detect AI Text or Humanize Text node, set the node's `idempotency_key` to `{{#sys.workflow_run_id#}}`. Retries within the same run then reuse one key, and the next run of the workflow gets a new one. If the same tool runs in more than one node of a workflow, add a different suffix in each node, such as `{{#sys.workflow_run_id#}}-intro`. Inside an iteration or loop, add the item's index as well, so each item has its own key. A key reused with different text or options is rejected with HTTP 422 (`idempotency_conflict`).

To start over after a failed or cancelled rewrite, use a new `idempotency_key` or leave it empty.

## Connection requirements

The plugin makes outbound HTTPS requests to `aicheckerhumanizer.com` only. On a self-hosted Dify, the plugin daemon needs internet access to that host. The requests use the standard `HTTPS_PROXY` and `NO_PROXY` environment variables when they're set.

## Privacy

See [PRIVACY.md](PRIVACY.md).
