# Privacy Policy

This plugin connects Dify to the AI Checker Humanizer API. It does not collect personal data for itself, has no analytics or telemetry, and stores nothing on disk. While a call is running, and after one that may have reached the API without a definite answer, it keeps a SHA-256 hash of the call's inputs and its idempotency key in memory for up to 23 hours, so a retry doesn't use credits twice. The text itself is not kept.

## Data the plugin sends

All requests go over HTTPS to `https://aicheckerhumanizer.com`, and nowhere else.

- **API key**: sent in the `Authorization` header of every request. Dify stores the key in its encrypted credential storage; the plugin never writes it to logs or tool output.
- **Text**: the text you pass to Detect AI Text or Humanize Text, plus the selected `mode` and `strength` for a rewrite.
- **Task IDs**: the ID you pass to Get Humanize Result.
- **Idempotency key**: the key you pass, or a random one the plugin creates, so a retried request doesn't use credits twice.

The text may contain personal data if you include it. Don't send text you aren't allowed to share with a third-party service.

## What AI Checker Humanizer does with it

AI Checker Humanizer processes the text to return a score or a rewrite. In summary, from its privacy policy:

- Text sent for detection isn't stored in its database. Passage fingerprints and scores are cached for 24 hours. With an idempotency key, the response scores and positions (not the text) are kept for 24 hours so a retry gets the same answer.
- Text sent for a rewrite is stored encrypted so the result can be fetched for about 70 minutes, and is deleted at the next cleanup after that window.
- For each request it keeps the time, the key ID, the word count and the credits used, without any text, for 90 days.
- It uses AI model providers to score and rewrite text. They don't train their models on API data.

Full policy, including the providers it uses and how long they keep data: https://aicheckerhumanizer.com/privacy

## What Dify keeps

Dify can store tool inputs and outputs, including the text and the rewrites, in its own workflow and conversation logs. Those copies follow your Dify workspace's retention settings, not the API's.

## Contact

Questions about this plugin or its data handling: support@aicheckerhumanizer.com
