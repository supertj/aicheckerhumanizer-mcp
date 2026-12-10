Select text on any web page and check whether it reads as AI-written, without copying it into another site by hand.

The script adds three commands to your userscript manager's menu: **Check selected text for AI**, **Set API key** and **Remove API key**. Nothing is added to the page until you run one of them, and no text leaves the page until you run the check.

## Two ways to use it

**Without an API key.** The script copies your selection to the clipboard and opens AI Checker Humanizer's [AI detector](https://aicheckerhumanizer.com/ai-detector) in a new tab. Paste the text there to see the score and highlighted sentences. Without an account, the web version checks up to 2,000 words at a time, 10 times a day, for free.

**With an API key.** The check runs in the background and a small panel opens in the corner of the page. It shows:

- an AI score from 0 to 100 and a verdict: Likely AI-written, Mixed or Likely human-written
- the sentences marked as likely AI, then the ones marked as suspicious
- the credits used and how many are left

Close the panel with × or Esc.

## Setting up a key

1. Sign in on aicheckerhumanizer.com and create a key under the API tab of your account page. Your first key comes with 5,000 trial credits that last 30 days. The trial needs a verified email that isn't a disposable address.
2. Open your userscript manager's menu on any page and choose **Set API key**. Paste the key (it starts with `ach_live_`).
3. Select some text and choose **Check selected text for AI**.

A check costs 1 credit per word scored, up to 10,000 words per check. You're only charged when there's a verdict. Text that's too short for a verdict is free.

## Good to know

- A verdict needs at least 150 words of English, or 200 words of Spanish, Portuguese or French. English and Portuguese results also list the flagged sentences. Spanish and French get a score and verdict for the whole text.
- If a check fails because of a network or server error, use **Try again** in the panel. The retry carries the same request ID, so a check that already went through isn't charged twice. Checking the same text again within 23 hours of the first check, even after reloading the page, brings back the saved result without a new charge.
- The script reads selections in the main page and in text boxes. It doesn't run inside embedded frames, and it can't read text from editors that draw on a canvas, such as Google Docs.
- Text in password fields is never sent.

## Privacy

Your key is kept in your userscript manager's storage. It's only sent to aicheckerhumanizer.com, together with the text you chose to check. Requests go without your browser cookies, and the script doesn't track the pages you visit.

The script asks your manager to run it apart from the page's own JavaScript, so the page can't read your key. If the manager reports that it ran the script inside the page on some site, the script won't ask for or use your key there and opens the web detector instead.

## Antifeature: membership

Results inside the page need an AI Checker Humanizer account with API credits, so the script is marked with the membership antifeature. Without a key you can still use the free web detector.

## Compatibility

Made for Tampermonkey and Violentmonkey. Greasemonkey 4 isn't supported.

Source code and tests: github.com/supertj/aicheckerhumanizer-mcp (`userscript` folder). MIT license.
