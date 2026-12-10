// ==UserScript==
// @name         AI Detector for Selected Text
// @namespace    https://github.com/supertj/aicheckerhumanizer-mcp
// @version      1.0.0
// @description  Check selected text for AI writing with AI Checker Humanizer. Without an API key, it copies the text and opens the free web detector. With a key, a small panel on the page shows the score and the sentences flagged as AI.
// @author       AI Checker Humanizer
// @copyright    2026, AI Checker Humanizer
// @license      MIT
// @homepageURL  https://github.com/supertj/aicheckerhumanizer-mcp/tree/main/userscript
// @supportURL   https://github.com/supertj/aicheckerhumanizer-mcp/issues
// @match        *://*/*
// @noframes
// @run-at       document-idle
// @inject-into  content
// @sandbox      DOM
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_setClipboard
// @connect      aicheckerhumanizer.com
// @antifeature  membership Showing results on the page needs an AI Checker Humanizer API key with credits. Without a key, the script opens the free web detector.
// ==/UserScript==

/* jshint esversion: 8 */
/* globals GM_info, GM_registerMenuCommand, GM_getValue, GM_setValue, GM_deleteValue, GM_listValues, GM_xmlhttpRequest, GM_openInTab, GM_setClipboard, module */

(function () {
  'use strict';

  const SITE = 'https://aicheckerhumanizer.com';
  const DETECTOR_URL = SITE + '/ai-detector';
  const ACCOUNT_API_URL = SITE + '/account?tab=api';
  const API_KEY_STORAGE = 'apiKey';
  const API_KEY_PATTERN = /^ach_live_[A-Za-z0-9]{32}$/;
  // The detect endpoint answers synchronously and can take up to 60 seconds.
  const REQUEST_TIMEOUT_MS = 70000;
  const MAX_WORDS = 10000;
  // The API also caps characters at 8 per allowed word (site/lib/engine/text checkLength).
  const CHARS_PER_WORD_LIMIT = 8;
  // Same-key retries are only safe while the API remembers the key (24 hours); stop a little earlier.
  const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
  // A saved request ID can be first sent up to RETRY_WINDOW_MS after it was saved, and the API remembers it
  // for 24 hours after that. Its record is kept until both have passed, so a later check never reuses an
  // ID the API may still hold under an older first use.
  const RECORD_LIFETIME_MS = 48 * 60 * 60 * 1000;

  const VERDICT_LABELS = { likely_ai: 'Likely AI-written', mixed: 'Mixed', likely_human: 'Likely human-written' };
  const LANGUAGE_NAMES = { en: 'English', es: 'Spanish', pt: 'Portuguese', fr: 'French' };

  // ---------- Pure helpers (covered by userscript/test) ----------

  /**
   * The text the user selected. A focused text field keeps its own selection, which
   * window.getSelection() doesn't report. Returns null for password fields so their
   * contents are never sent.
   */
  function readSelection(doc) {
    let active = doc.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    const tag = active && typeof active.tagName === 'string' ? active.tagName.toUpperCase() : '';
    if (tag === 'INPUT' && String(active.type).toLowerCase() === 'password') return null;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      try {
        const start = active.selectionStart;
        const end = active.selectionEnd;
        if (typeof start === 'number' && typeof end === 'number' && end > start) return String(active.value).slice(start, end);
      } catch (error) {
        // Some input types (email, number) throw on selectionStart; use the page selection instead.
      }
    }
    const view = doc.defaultView;
    const selection = view && view.getSelection ? view.getSelection() : null;
    return selection ? selection.toString() : '';
  }

  /** Seconds from a Retry-After header (seconds or HTTP date), falling back to the body's retryAfter. */
  function retryAfterSeconds(headerText, body, now) {
    const match = /^retry-after:[ \t]*(.+?)[ \t]*$/im.exec(headerText || '');
    if (match) {
      if (/^\d+$/.test(match[1])) return Number(match[1]);
      const when = Date.parse(match[1]);
      if (!Number.isNaN(when)) return Math.max(0, Math.ceil((when - now) / 1000));
    }
    return body && typeof body.retryAfter === 'number' && body.retryAfter >= 0 ? Math.ceil(body.retryAfter) : null;
  }

  function formatWait(seconds) {
    if (seconds === null) return 'a moment';
    if (seconds < 60) return seconds <= 1 ? '1 second' : seconds + ' seconds';
    if (seconds < 3600) {
      const minutes = Math.ceil(seconds / 60);
      return minutes === 1 ? '1 minute' : minutes + ' minutes';
    }
    const hours = Math.ceil(seconds / 3600);
    return hours === 1 ? '1 hour' : hours + ' hours';
  }

  function formatNumber(value) {
    return typeof value === 'number' ? value.toLocaleString('en-US') : '?';
  }

  function languageName(code) {
    return LANGUAGE_NAMES[code] || String(code || 'unknown').toUpperCase();
  }

  function verdictLabel(label) {
    return VERDICT_LABELS[label] || String(label);
  }

  function sentenceText(sentence, text) {
    if (typeof sentence.text === 'string') return sentence.text;
    if (typeof sentence.start === 'number' && typeof sentence.end === 'number') return text.slice(sentence.start, sentence.end);
    return '';
  }

  /** Turns a detected result (HTTP 200 with a verdict) into what the panel shows. */
  function describeResult(body, text) {
    const verdict = body.verdict;
    const parts = verdict.basis === 'per_language' && Array.isArray(verdict.parts)
      ? verdict.parts.filter((part) => part && typeof part === 'object' && typeof part.label === 'string')
      : null;
    if (parts ? parts.length === 0 : typeof verdict.label !== 'string') return null;
    const lines = parts
      ? parts.map((part) => languageName(part.language) + ' (' + formatNumber(part.words) + ' words): ' + verdictLabel(part.label))
      : [verdictLabel(verdict.label)];
    const languages = Array.isArray(body.languages) ? body.languages : [];
    const sentences = Array.isArray(body.sentences) ? body.sentences : [];
    const pick = (color) => sentences.filter((sentence) => sentence && sentence.color === color)
      .map((sentence) => sentenceText(sentence, text).trim())
      .filter(Boolean);
    const credits = body.replayed
      ? 'Saved result, no new charge. ' + formatNumber(body.creditsRemaining) + ' credits left.'
      : formatNumber(body.creditsCharged) + ' credits used. ' + formatNumber(body.creditsRemaining) + ' left.';
    return {
      type: 'result',
      score: typeof body.score === 'number' ? body.score : null,
      tone: verdict.basis === 'per_language' ? 'neutral' : toneOf(verdict.label),
      verdictLines: lines,
      // Spanish and French get a whole-text verdict only; skip the sentence lists for them.
      sentenceLevel: languages.some((part) => part && part.sentenceLevel && part.scoredWords > 0),
      aiSentences: pick('ai'),
      suspiciousSentences: pick('suspicious'),
      credits: credits,
    };
  }

  function toneOf(label) {
    return label === 'likely_ai' ? 'ai' : label === 'mixed' ? 'mixed' : label === 'likely_human' ? 'human' : 'neutral';
  }

  function noVerdict(reason) {
    switch (reason) {
      case 'too_short':
        return { type: 'notice', message: 'Too short for a verdict. Select at least 150 words (200 for Spanish, Portuguese or French). No credits were used.', retry: null };
      case 'no_language_long_enough':
        return { type: 'notice', message: 'This text mixes languages, and none of them is long enough for a verdict on its own. No credits were used.', retry: null };
      case 'too_many_unscored':
        // The API saves this answer under the idempotency key, so a retry needs a new key to run again.
        return { type: 'notice', message: "The detector couldn't score enough of this text. No credits were used. Try again.", retry: 'new' };
      default:
        return { type: 'notice', message: 'No verdict for this text. No credits were used.', retry: null };
    }
  }

  function serverMessage(body, fallback) {
    return body && typeof body.message === 'string' && body.message ? body.message : fallback;
  }

  /**
   * Maps a response from POST /api/v1/detect to what the panel shows.
   * retry: 'same' resends with the same Idempotency-Key, so a check that already went
   * through is returned again without a second charge; 'new' starts a fresh check.
   */
  function interpretResponse(response, text, now) {
    if (response.networkError) {
      return {
        type: 'error',
        message: response.timedOut
          ? 'No answer from AI Checker Humanizer in time. The check may still have gone through. Retrying won\'t charge you twice.'
          : 'Couldn\'t reach AI Checker Humanizer. Check your connection and retry. Retrying won\'t charge you twice.',
        retry: 'same',
      };
    }
    const status = response.status;
    let body = null;
    try {
      body = JSON.parse(response.responseText);
    } catch (error) {
      body = null;
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) body = null;
    const wait = retryAfterSeconds(response.responseHeaders, body, now);

    if (status >= 200 && status < 300) {
      if (!body || !('score' in body) || !('verdict' in body)) {
        return { type: 'error', message: 'Got an unexpected response. Retry to fetch the result. You won\'t be charged twice.', retry: 'same' };
      }
      const result = body.verdict && typeof body.verdict === 'object' ? describeResult(body, text) : null;
      if (result) return result;
      if (body.verdict === null) return noVerdict(body.reason);
      return { type: 'error', message: 'Got an unexpected response. Retry to fetch the result. You won\'t be charged twice.', retry: 'same' };
    }

    const code = body && typeof body.error === 'string' ? body.error : null;
    switch (code) {
      case 'unauthorized':
        return { type: 'error', message: 'Your API key was rejected. It may be mistyped or revoked. Choose "Set API key" in the userscript menu to enter a new one.', retry: null, offerWebDetector: true };
      case 'insufficient_credits':
      case 'trial_paused':
        if (body.autoTopUp === 'pending') {
          return { type: 'error', message: 'Your auto top-up hasn\'t finished yet. Try again in ' + formatWait(wait) + '.', retry: 'same', retryAfter: wait };
        }
        return {
          type: 'error',
          message: code === 'trial_paused'
            ? 'Free trial credits are paused for today. Paid credits still work.'
            : 'Not enough API credits. This check needs ' + formatNumber(body.creditsNeeded) + ' and you have ' + formatNumber(body.creditsRemaining) + '.',
          retry: null,
          offerWebDetector: true,
          offerCredits: true,
        };
      case 'too_long': {
        const maxWords = typeof body.maxWords === 'number' ? body.maxWords : MAX_WORDS;
        const maxChars = maxWords * CHARS_PER_WORD_LIMIT;
        // Too many characters for the word count (long URLs, code, text without spaces).
        if (typeof body.words === 'number' && body.words <= maxWords && typeof body.chars === 'number' && body.chars > maxChars) {
          return { type: 'error', message: 'This selection is ' + formatNumber(body.chars) + ' characters. One check takes up to ' + formatNumber(maxChars) + ' characters.', retry: null };
        }
        return { type: 'error', message: 'This selection is ' + formatNumber(body.words) + ' words. One check takes up to ' + formatNumber(maxWords) + ' words.', retry: null };
      }
      case 'language_unsupported':
        return { type: 'error', message: 'None of this text is in a language the detector supports: English, Spanish, Portuguese or French.', retry: null };
      case 'idempotency_conflict':
        return { type: 'error', message: serverMessage(body, 'This request conflicted with an earlier one.'), retry: 'new' };
      case 'in_progress':
        return { type: 'error', message: 'This check is still running. Try again in ' + formatWait(wait) + '.', retry: 'same', retryAfter: wait };
      case 'rate_limited':
        return {
          type: 'error',
          message: body.reason === 'too_many_concurrent'
            ? 'Too many checks are running on your account. Try again in ' + formatWait(wait) + '.'
            : 'You\'ve hit the hourly request limit. Try again in ' + formatWait(wait) + '.',
          retry: 'same',
          retryAfter: wait,
        };
      case 'api_paused':
        return { type: 'error', message: serverMessage(body, 'Your account is paused until midnight UTC.'), retry: null };
      case 'capacity':
      case 'detection_unavailable':
      case 'unavailable':
        return { type: 'error', message: 'The detector is busy or briefly unavailable. Try again in ' + formatWait(wait) + '. You won\'t be charged twice.', retry: 'same', retryAfter: wait };
      case 'bad_request':
        return { type: 'error', message: serverMessage(body, 'The request was invalid.'), retry: null };
      default:
        if (status === 429) {
          // A throttle page without our JSON body (from a proxy or the CDN): wait, then resend the same request.
          return { type: 'error', message: 'Too many requests right now. Try again in ' + formatWait(wait) + '.', retry: 'same', retryAfter: wait };
        }
        if (status >= 500 || status === 0) {
          return { type: 'error', message: 'AI Checker Humanizer had a problem (HTTP ' + status + '). Try again in ' + formatWait(wait) + '. You won\'t be charged twice.', retry: 'same', retryAfter: wait };
        }
        return { type: 'error', message: serverMessage(body, 'Unexpected response (HTTP ' + status + ').'), retry: null };
    }
  }

  /** Sends one check through GM_xmlhttpRequest (or a stand-in in tests) and resolves with the raw response. */
  function postDetect(request, options) {
    return new Promise((resolve) => {
      const timeoutMs = options.timeoutMs || REQUEST_TIMEOUT_MS;
      let settled = false;
      let handle = null;
      const finish = (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        resolve(response);
      };
      // Tampermonkey's fetch mode (used for anonymous requests) ignores the timeout option, so keep our own deadline.
      const deadline = setTimeout(() => {
        finish({ networkError: true, timedOut: true });
        if (handle && typeof handle.abort === 'function') handle.abort();
      }, timeoutMs + 5000);
      try {
        handle = request({
          method: 'POST',
          url: options.baseUrl + '/api/v1/detect',
          headers: {
            Authorization: 'Bearer ' + options.apiKey,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Idempotency-Key': options.idempotencyKey,
          },
          data: JSON.stringify({ text: options.text }),
          timeout: timeoutMs,
          // Don't send the user's aicheckerhumanizer.com cookies; the key is the only credential.
          anonymous: true,
          onload: (response) => finish({ status: response.status, responseText: response.responseText, responseHeaders: response.responseHeaders }),
          onerror: () => finish({ networkError: true }),
          onabort: () => finish({ networkError: true }),
          ontimeout: () => finish({ networkError: true, timedOut: true }),
        });
      } catch (error) {
        finish({ networkError: true });
      }
    });
  }

  async function checkText(request, options, now) {
    const response = await postDetect(request, options);
    try {
      return interpretResponse(response, options.text, now());
    } catch (error) {
      return { type: 'error', message: 'Got an unexpected response. Retry to fetch the result. You won\'t be charged twice.', retry: 'same' };
    }
  }

  /**
   * True when the userscript manager runs this script apart from the page's own JavaScript.
   * Only then is it safe to ask for, hold and send the API key: in the page context, a page
   * could hook prompt() or the request and read the key. Tampermonkey reports sandboxMode
   * ('dom' for the isolated content-script world), Violentmonkey reports injectInto.
   */
  function isolatedFromPage(info) {
    return Boolean(info) && (info.sandboxMode === 'dom' || info.injectInto === 'content');
  }

  /**
   * A short fingerprint of the API key and the selected text (cyrb53), so the request ID for a text can be
   * remembered across page loads without storing the text or the key a second time. A rare collision
   * only makes the API answer idempotency_conflict, which starts a fresh check.
   */
  function fingerprint(value) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 2654435761);
      h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  const core = {
    API_KEY_PATTERN, isolatedFromPage, fingerprint, readSelection, retryAfterSeconds, formatWait,
    interpretResponse, postDetect, checkText,
  };

  // Node tests load this file as a module; userscript managers always define GM_info.
  if (typeof GM_info === 'undefined' && typeof module === 'object' && module.exports) {
    module.exports = core;
    return;
  }

  // ---------- Page UI ----------

  const STYLE = `
    :host { all: initial; }
    .panel {
      --bg: #ffffff; --fg: #18181b; --muted: #52525b; --border: #e4e4e7; --soft: #f4f4f5;
      --ai: #dc2626; --ai-soft: #fee2e2; --mixed: #b45309; --mixed-soft: #fef3c7; --human: #15803d; --primary: #2563eb; --on-primary: #ffffff;
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
      width: min(380px, calc(100vw - 32px)); max-height: min(70vh, 560px); overflow: auto;
      box-sizing: border-box; padding: 14px 16px 16px; border: 1px solid var(--border); border-radius: 10px;
      background: var(--bg); color: var(--fg); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
      font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; text-align: left;
    }
    @media (prefers-color-scheme: dark) {
      .panel {
        --bg: #18181b; --fg: #f4f4f5; --muted: #a1a1aa; --border: #3f3f46; --soft: #27272a;
        --ai: #f87171; --ai-soft: #450a0a; --mixed: #fbbf24; --mixed-soft: #422006; --human: #4ade80; --primary: #60a5fa; --on-primary: #0b1220;
      }
    }
    .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
    .title { font-weight: 600; font-size: 14px; }
    .close { all: unset; cursor: pointer; width: 28px; height: 28px; border-radius: 6px; text-align: center; line-height: 28px; font-size: 18px; color: var(--muted); }
    .close:hover, .close:focus-visible { background: var(--soft); color: var(--fg); }
    .score { display: flex; align-items: baseline; gap: 10px; margin: 2px 0 4px; }
    .score b { font-size: 32px; line-height: 1.1; font-weight: 600; }
    .score span { color: var(--muted); }
    .tone-ai b, .tone-ai .verdict { color: var(--ai); }
    .tone-mixed b, .tone-mixed .verdict { color: var(--mixed); }
    .tone-human b, .tone-human .verdict { color: var(--human); }
    .verdict { margin: 0; font-weight: 600; }
    .meta { margin: 8px 0 0; color: var(--muted); font-size: 13px; }
    h3 { margin: 14px 0 6px; font-size: 13px; font-weight: 600; }
    ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; }
    li { padding: 6px 8px; border-radius: 6px; border-left: 3px solid var(--ai); background: var(--ai-soft); }
    li.suspicious { border-left-color: var(--mixed); background: var(--mixed-soft); }
    p { margin: 0; }
    .muted { color: var(--muted); }
    .actions { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
    .actions button { all: unset; box-sizing: border-box; cursor: pointer; text-align: center; padding: 7px 12px; border-radius: 6px; font-weight: 500; border: 1px solid var(--border); color: var(--fg); }
    .actions button.primary { background: var(--primary); border-color: var(--primary); color: var(--on-primary); }
    .actions button:hover { filter: brightness(0.95); }
    .actions button:disabled { opacity: 0.5; cursor: default; filter: none; }
    .actions button:focus-visible, .close:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
    .spinner { display: inline-block; width: 12px; height: 12px; margin-right: 8px; border: 2px solid var(--border); border-top-color: var(--primary); border-radius: 50%; animation: spin 0.8s linear infinite; vertical-align: -2px; }
    @keyframes spin { to { transform: rotate(360deg); } }
  `;

  let host = null;
  let container = null;
  let body = null;
  // Where the next panel goes: inside the modal dialog that holds the selection, if there is one.
  let mountTarget = null;
  // Every new panel content bumps this, so a late answer can't replace whatever the panel shows now.
  let panelToken = 0;
  // Checks on this page that are in flight or may have gone through, by API key and exact text.
  const jobs = new Map();
  // Request IDs by fingerprint of key and text, kept in the manager's storage for the API's replay window.
  // Checking the same text again within that window, even after a reload, reuses the ID: the API then
  // returns the saved result instead of charging again.
  // One storage value per fingerprint, so tabs writing at the same time never overwrite each other's IDs.
  const REQUEST_ID_PREFIX = 'requestId:';
  const isolated = isolatedFromPage(typeof GM_info === 'object' ? GM_info : null);
  const NOT_ISOLATED = 'Your userscript manager runs this script inside the page on this site, where the page could read an API key. The script doesn\'t use your key here, so checks open the free web detector instead.';

  function onKeydown(event) {
    if (event.key !== 'Escape') return;
    // A panel the user can't see (say, inside a dialog the page has closed) leaves Escape to the page.
    if (!host || !host.isConnected || !host.getClientRects().length) return;
    // This Escape was for the panel: don't let it also close a dialog or form on the page.
    event.preventDefault();
    event.stopPropagation();
    closePanel();
  }

  function closePanel() {
    panelToken += 1;
    if (host) host.remove();
    host = null;
    container = null;
    body = null;
    document.removeEventListener('keydown', onKeydown, true);
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function applyStyles(root) {
    // A constructed stylesheet isn't blocked by a page's style-src CSP the way a <style> element can be.
    if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in root) {
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(STYLE);
        root.adoptedStyleSheets = [sheet];
        return;
      } catch (error) {
        // Some content-script sandboxes can't adopt stylesheets; fall back to a <style> element.
      }
    }
    root.appendChild(element('style', '', STYLE));
  }

  function isModal(node) {
    try {
      return node.tagName === 'DIALOG' && node.matches(':modal');
    } catch (error) {
      return false;
    }
  }

  /** The open modal dialog around a node (crossing shadow roots), or null. */
  function modalAround(node) {
    let current = node && node.nodeType !== 1 ? node.parentNode : node;
    while (current) {
      if (isModal(current)) return current;
      current = current.parentNode || (current.host !== undefined ? current.host : null);
    }
    return null;
  }

  /** An open modal dialog makes the rest of the page inert, so the panel has to live inside the top one. */
  function panelParent() {
    if (mountTarget && mountTarget.isConnected && isModal(mountTarget)) return mountTarget;
    // Opening a modal moves focus into it, so the focused element's modal is usually the top one.
    const focused = modalAround(document.activeElement);
    if (focused) return focused;
    try {
      const modals = document.querySelectorAll('dialog:modal');
      // The most recently opened modal is on top; without a selection to go by, the last one in the page is the best guess.
      if (modals.length) return modals[modals.length - 1];
    } catch (error) {
      // Browsers without :modal have no inert modal dialogs to work around.
    }
    return document.documentElement;
  }

  /** Shows the panel with new content and returns its token. Server text only ever goes through textContent. */
  function showPanel(fill) {
    if (!host) {
      host = document.createElement('div');
      // A closed shadow root keeps page styles out and page scripts away from the panel's nodes.
      const shadow = host.attachShadow({ mode: 'closed' });
      applyStyles(shadow);
      container = element('div', 'panel');
      container.setAttribute('role', 'dialog');
      container.setAttribute('aria-label', 'AI detector');
      const head = element('div', 'head');
      head.appendChild(element('div', 'title', 'AI detector'));
      const close = element('button', 'close', '×');
      close.setAttribute('aria-label', 'Close');
      close.addEventListener('click', closePanel);
      head.appendChild(close);
      container.appendChild(head);
      // Screen readers announce the result when it replaces the loading line.
      body = element('div');
      body.setAttribute('aria-live', 'polite');
      container.appendChild(body);
      shadow.appendChild(container);
      document.addEventListener('keydown', onKeydown, true);
    }
    const parent = panelParent();
    if (host.parentNode !== parent) parent.appendChild(host);
    while (body.firstChild) body.removeChild(body.firstChild);
    fill(body);
    panelToken += 1;
    return panelToken;
  }

  function addActions(panel, buttons) {
    if (!buttons.length) return;
    const row = element('div', 'actions');
    buttons.forEach((button) => {
      const node = element('button', button.primary ? 'primary' : '', button.label);
      node.addEventListener('click', button.onClick);
      if (button.disabledFor > 0) {
        node.disabled = true;
        setTimeout(() => { node.disabled = false; }, button.disabledFor);
      }
      row.appendChild(node);
    });
    panel.appendChild(row);
  }

  function showMessage(message, detail) {
    showPanel((panel) => {
      panel.appendChild(element('p', '', message));
      if (detail) panel.appendChild(element('p', 'meta', detail));
    });
  }

  function openWebDetector(text, detail) {
    let opened = false;
    const token = panelToken;
    const open = (confirmed) => {
      if (opened) return;
      opened = true;
      GM_openInTab(DETECTOR_URL, { active: true, insert: true });
      // Don't replace something the panel started showing in the meantime.
      if (token !== panelToken) return;
      showMessage(
        confirmed
          ? 'Copied the selected text. Paste it into the AI detector in the new tab.'
          : 'Opened the AI detector in a new tab. Paste your selection there. If something else gets pasted, copy the selection with Ctrl+C (\u2318C on a Mac) and paste again.',
        detail || 'To see results here instead, choose "Set API key" in the userscript menu.'
      );
    };
    // Tampermonkey calls back once the text is on the clipboard, so only then do we say it was copied.
    // Managers without that callback get a short wait and a message that doesn't promise the copy.
    GM_setClipboard(text, 'text', () => open(true));
    setTimeout(() => open(false), 1000);
  }

  function renderOutcome(outcome, job) {
    showPanel((panel) => {
      if (outcome.type === 'result') {
        if (outcome.score !== null) {
          const score = element('div', 'score tone-' + outcome.tone);
          score.appendChild(element('b', '', String(outcome.score)));
          score.appendChild(element('span', '', 'AI score out of 100'));
          panel.appendChild(score);
        }
        const verdicts = element('div', 'tone-' + outcome.tone);
        outcome.verdictLines.forEach((line) => verdicts.appendChild(element('p', 'verdict', line)));
        panel.appendChild(verdicts);
        if (outcome.sentenceLevel) {
          panel.appendChild(element('h3', '', outcome.aiSentences.length ? 'Likely AI sentences (' + outcome.aiSentences.length + ')' : 'No sentences flagged as likely AI'));
          if (outcome.aiSentences.length) {
            const list = element('ul');
            outcome.aiSentences.forEach((sentence) => list.appendChild(element('li', '', sentence)));
            panel.appendChild(list);
          }
          if (outcome.suspiciousSentences.length) {
            panel.appendChild(element('h3', '', 'Suspicious sentences (' + outcome.suspiciousSentences.length + ')'));
            const list = element('ul');
            outcome.suspiciousSentences.forEach((sentence) => list.appendChild(element('li', 'suspicious', sentence)));
            panel.appendChild(list);
          }
        }
        panel.appendChild(element('p', 'meta', outcome.credits));
        return;
      }
      panel.appendChild(element('p', '', outcome.message));
      const buttons = [];
      if (outcome.retry) {
        buttons.push({ label: 'Try again', primary: true, disabledFor: Math.max(0, (job.retryAt || 0) - Date.now()), onClick: () => retry(job, outcome.retry) });
      }
      if (outcome.offerCredits) buttons.push({ label: 'Buy API credits', primary: !outcome.retry, onClick: () => GM_openInTab(ACCOUNT_API_URL, { active: true, insert: true }) });
      if (outcome.offerWebDetector) buttons.push({ label: 'Use the free web detector', onClick: () => openWebDetector(job.text) });
      addActions(panel, buttons);
    });
  }

  /** The saved record for this fingerprint, inside the replay window or not; records past their lifetime are removed. */
  function requestRecord(print) {
    const entry = GM_getValue(REQUEST_ID_PREFIX + print, null);
    if (entry && typeof entry.id === 'string' && typeof entry.at === 'number' && typeof entry.gen === 'number' && Date.now() - entry.at <= RECORD_LIFETIME_MS) return entry;
    if (entry !== null) GM_deleteValue(REQUEST_ID_PREFIX + print);
    return null;
  }

  /** The saved request for this fingerprint if it's still inside the replay window. */
  function savedRequest(print) {
    const entry = requestRecord(print);
    return entry && Date.now() - entry.at <= RETRY_WINDOW_MS ? entry : null;
  }

  function saveRequest(job) {
    GM_setValue(REQUEST_ID_PREFIX + job.print, { id: job.idempotencyKey, at: job.createdAt, retryAt: job.retryAt, gen: job.gen });
  }

  /**
   * The request ID is derived from the key and text and a generation number, rather than drawn at
   * random: two tabs that check the same text before their storage has synced compute the same ID, so
   * the API treats them as one request. Once an ID's replay window has passed, the next check of the
   * same text moves on to the next generation, so it never reuses an ID the API may still remember.
   */
  function requestKey(print, generation) {
    return 'us-' + print + '-' + generation;
  }

  /** The latest Retry-After deadline for this request, including one another tab saved. */
  function latestRetryAt(job) {
    const saved = savedRequest(job.print);
    const savedRetryAt = saved && saved.id === job.idempotencyKey && typeof saved.retryAt === 'number' ? saved.retryAt : 0;
    return Math.max(job.retryAt || 0, savedRetryAt);
  }

  /** Removes saved request records past their lifetime, so storage doesn't grow. */
  function pruneRequestIds() {
    GM_listValues().forEach((name) => {
      if (name.indexOf(REQUEST_ID_PREFIX) === 0) requestRecord(name.slice(REQUEST_ID_PREFIX.length));
    });
  }

  /**
   * The job for this key and text at a generation (at least `minimumGeneration`): the saved one when it
   * matches, otherwise a new one. A generation moves on after an answer that a replay would just repeat
   * (too much unscored, or a conflicting request), and once the saved ID's replay window has passed.
   * A reused ID keeps the time it was first saved, so its retry window never stretches past the API's.
   */
  function jobFor(text, apiKey, minimumGeneration) {
    const id = apiKey + '\n' + text;
    const print = fingerprint(id);
    const record = requestRecord(print);
    const saved = record && Date.now() - record.at <= RETRY_WINDOW_MS ? record : null;
    const savedGeneration = record ? (saved ? record.gen : record.gen + 1) : 0;
    const generation = Math.max(minimumGeneration || 0, savedGeneration);
    const reuse = saved && saved.gen === generation ? saved : null;
    const job = {
      id: id, print: print, text: text, apiKey: apiKey, gen: generation,
      idempotencyKey: reuse ? reuse.id : requestKey(print, generation),
      createdAt: reuse ? reuse.at : Date.now(),
      retryAt: reuse && typeof reuse.retryAt === 'number' ? reuse.retryAt : 0,
      request: null, lastOutcome: null,
    };
    if (!reuse) saveRequest(job);
    return job;
  }

  /** Shows the loading panel and puts the answer in it, unless the panel moved on to something else first. */
  function waitFor(job) {
    const request = job.request;
    const token = showPanel((panel) => {
      const line = element('p', 'muted');
      line.appendChild(element('span', 'spinner'));
      line.appendChild(document.createTextNode('Checking the selected text…'));
      panel.appendChild(line);
    });
    request.then((outcome) => {
      if (token === panelToken) renderOutcome(outcome, job);
    });
  }

  function startCheck(job) {
    const request = checkText(GM_xmlhttpRequest, { baseUrl: SITE, apiKey: job.apiKey, text: job.text, idempotencyKey: job.idempotencyKey }, Date.now)
      .catch(() => ({ type: 'error', message: 'Something went wrong while checking. Retry to fetch the result. You won\'t be charged twice.', retry: 'same' }))
      .then((outcome) => {
        job.request = null;
        job.lastOutcome = outcome;
        if (outcome.retry === 'same') {
          // The check may have gone through: keep its request ID for the next try on the same text.
          job.retryAt = Math.max(latestRetryAt(job), Date.now() + (typeof outcome.retryAfter === 'number' ? outcome.retryAfter * 1000 : 0));
          // Saved too, so a reload during the wait doesn't send the request early. Only while the saved
          // entry is still this request's: a newer one for the same text must not be overwritten.
          const saved = savedRequest(job.print);
          if (saved && saved.id === job.idempotencyKey) saveRequest(job);
        } else {
          if (jobs.get(job.id) === job) jobs.delete(job.id);
          // The API saved an answer under this ID that a retry would only replay (no verdict because too
          // much went unscored, or a conflicting request): move this text on to the next generation.
          if (outcome.retry === 'new') jobFor(job.text, job.apiKey, job.gen + 1);
        }
        return outcome;
      });
    job.request = request;
    jobs.set(job.id, job);
    waitFor(job);
  }

  /** Sends the same request again (same key, same request ID), or waits for the copy already in flight. */
  function resend(job) {
    if (job.request) {
      waitFor(job);
      return;
    }
    if (Date.now() - job.createdAt > RETRY_WINDOW_MS) {
      if (jobs.get(job.id) === job) jobs.delete(job.id);
      showMessage('This check is too old to retry without a new charge. Select the text and choose "Check selected text for AI" to run a new check.');
      return;
    }
    job.retryAt = latestRetryAt(job);
    if (Date.now() < job.retryAt) {
      // Still inside Retry-After: show the last answer again (its Try again button unlocks when the wait
      // ends), or after a reload, how long is left.
      if (job.lastOutcome) renderOutcome(job.lastOutcome, job);
      else showMessage('You can check this text again in ' + formatWait(Math.ceil((job.retryAt - Date.now()) / 1000)) + '.');
      return;
    }
    startCheck(job);
  }

  /** Starts a check, unless a Retry-After for its request ID (from any tab) hasn't passed yet. */
  function run(job) {
    if (Date.now() < job.retryAt) {
      jobs.set(job.id, job);
      resend(job);
      return;
    }
    startCheck(job);
  }

  function retry(job, mode) {
    const apiKey = isolated ? GM_getValue(API_KEY_STORAGE, '') : '';
    // The retry must go out with the key that made the original request; with another account's
    // key the same request ID would start a new, separately charged check.
    if (apiKey !== job.apiKey) {
      showMessage(apiKey
        ? 'Your API key changed after this check started. Select the text and choose "Check selected text for AI" to check it with the new key.'
        : 'Your API key was removed. Select the text and choose "Check selected text for AI" to open the free web detector.');
      return;
    }
    if (mode === 'same') resend(job);
    else run(jobFor(job.text, apiKey, job.gen + 1));
  }

  /** The node the selection lives in: the focused text field, or where the page selection starts. */
  function selectionNode() {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return active;
    const selection = document.defaultView && document.defaultView.getSelection ? document.defaultView.getSelection() : null;
    return selection && selection.anchorNode ? selection.anchorNode : null;
  }

  function checkSelection() {
    mountTarget = modalAround(selectionNode());
    const text = readSelection(document);
    if (text === null) {
      showMessage('Text in password fields is never sent. Select other text and try again.');
      return;
    }
    if (!text.trim()) {
      showMessage('Select some text on the page first, then choose "Check selected text for AI" again.');
      return;
    }
    if (!isolated) {
      // Don't even read the saved key here: this context is shared with the page.
      openWebDetector(text, NOT_ISOLATED);
      return;
    }
    const apiKey = GM_getValue(API_KEY_STORAGE, '');
    if (!apiKey) {
      openWebDetector(text);
      return;
    }
    const earlier = jobs.get(apiKey + '\n' + text);
    if (earlier && Date.now() - earlier.createdAt <= RETRY_WINDOW_MS) {
      resend(earlier);
      return;
    }
    pruneRequestIds();
    run(jobFor(text, apiKey, 0));
  }

  /**
   * Forgets the checks in flight on this page: they belong to a key that's no longer used. Saved request
   * IDs stay until they expire. They're stored by key and text, so they only come back with the same key
   * and text, where reusing them is what keeps the API from charging twice.
   */
  function forgetChecks() {
    jobs.clear();
  }

  function setApiKey() {
    if (!isolated) {
      showMessage(NOT_ISOLATED);
      return;
    }
    const entered = window.prompt('Paste your AI Checker Humanizer API key (it starts with ach_live_). It is saved in your userscript manager and only sent to aicheckerhumanizer.com.');
    if (entered === null) return;
    const key = entered.trim();
    if (!key) return;
    if (!API_KEY_PATTERN.test(key)) {
      showMessage('That doesn\'t look like an AI Checker Humanizer API key. Keys start with ach_live_ followed by 32 letters and numbers.');
      return;
    }
    // Saving the same key again keeps pending checks, so their retries still can't be charged twice.
    if (key !== GM_getValue(API_KEY_STORAGE, '')) forgetChecks();
    GM_setValue(API_KEY_STORAGE, key);
    showMessage('API key saved. Select text and choose "Check selected text for AI" to see results here.');
  }

  function removeApiKey() {
    forgetChecks();
    if (!isolated) {
      GM_deleteValue(API_KEY_STORAGE);
      showMessage('Any saved API key was removed. Checks open the free web detector.');
      return;
    }
    if (!GM_getValue(API_KEY_STORAGE, '')) {
      showMessage('No API key is saved. Checks open the free web detector.');
      return;
    }
    GM_deleteValue(API_KEY_STORAGE);
    showMessage('API key removed. Checks now open the free web detector.');
  }

  GM_registerMenuCommand('Check selected text for AI', checkSelection);
  GM_registerMenuCommand('Set API key', setApiKey);
  GM_registerMenuCommand('Remove API key', removeApiKey);
})();
