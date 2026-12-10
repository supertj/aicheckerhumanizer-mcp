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
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_setClipboard
// @connect      aicheckerhumanizer.com
// @antifeature  membership Showing results on the page needs an AI Checker Humanizer API key with credits. Without a key, the script opens the free web detector.
// ==/UserScript==

/* jshint esversion: 8 */
/* globals GM_info, GM_registerMenuCommand, GM_getValue, GM_setValue, GM_deleteValue, GM_xmlhttpRequest, GM_openInTab, GM_setClipboard, module */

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

  /** A random UUID v4. crypto.randomUUID only exists on HTTPS pages; getRandomValues works everywhere. */
  function newIdempotencyKey(cryptoApi) {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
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
    const lines = verdict.basis === 'per_language' && Array.isArray(verdict.parts)
      ? verdict.parts.map((part) => languageName(part.language) + ' (' + formatNumber(part.words) + ' words): ' + verdictLabel(part.label))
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
        return { type: 'notice', message: "We couldn't score enough of this text. No credits were used. Try again.", retry: 'new' };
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
          ? 'No answer from AI Checker Humanizer in time. The check may still have gone through. Retrying within 24 hours won\'t charge you twice.'
          : 'Couldn\'t reach AI Checker Humanizer. Check your connection and retry. Retrying within 24 hours won\'t charge you twice.',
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
      if (body.verdict && typeof body.verdict === 'object') return describeResult(body, text);
      return noVerdict(body.reason);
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
      case 'too_long':
        return { type: 'error', message: 'This selection is ' + formatNumber(body.words) + ' words. One check takes up to ' + formatNumber(typeof body.maxWords === 'number' ? body.maxWords : MAX_WORDS) + ' words.', retry: null };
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
        if (status >= 500 || status === 0) {
          return { type: 'error', message: 'AI Checker Humanizer had a problem (HTTP ' + status + '). Try again in ' + formatWait(wait) + '. You won\'t be charged twice.', retry: 'same', retryAfter: wait };
        }
        return { type: 'error', message: serverMessage(body, 'Unexpected response (HTTP ' + status + ').'), retry: null };
    }
  }

  /** Sends one check through GM_xmlhttpRequest (or a stand-in in tests) and resolves with the raw response. */
  function postDetect(request, options) {
    return new Promise((resolve) => {
      request({
        method: 'POST',
        url: options.baseUrl + '/api/v1/detect',
        headers: {
          Authorization: 'Bearer ' + options.apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Idempotency-Key': options.idempotencyKey,
        },
        data: JSON.stringify({ text: options.text }),
        timeout: options.timeoutMs || REQUEST_TIMEOUT_MS,
        // Don't send the user's aicheckerhumanizer.com cookies; the key is the only credential.
        anonymous: true,
        onload: (response) => resolve({ status: response.status, responseText: response.responseText, responseHeaders: response.responseHeaders }),
        onerror: () => resolve({ networkError: true }),
        onabort: () => resolve({ networkError: true }),
        ontimeout: () => resolve({ networkError: true, timedOut: true }),
      });
    });
  }

  async function checkText(request, options, now) {
    const response = await postDetect(request, options);
    return interpretResponse(response, options.text, now());
  }

  const core = {
    API_KEY_PATTERN, readSelection, newIdempotencyKey, retryAfterSeconds, formatWait,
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
      --ai: #dc2626; --ai-soft: #fee2e2; --mixed: #b45309; --mixed-soft: #fef3c7; --human: #15803d; --primary: #2563eb;
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
      width: min(380px, calc(100vw - 32px)); max-height: min(70vh, 560px); overflow: auto;
      box-sizing: border-box; padding: 14px 16px 16px; border: 1px solid var(--border); border-radius: 10px;
      background: var(--bg); color: var(--fg); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
      font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; text-align: left;
    }
    @media (prefers-color-scheme: dark) {
      .panel {
        --bg: #18181b; --fg: #f4f4f5; --muted: #a1a1aa; --border: #3f3f46; --soft: #27272a;
        --ai: #f87171; --ai-soft: #450a0a; --mixed: #fbbf24; --mixed-soft: #422006; --human: #4ade80; --primary: #60a5fa;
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
    .actions button.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
    .actions button:hover { filter: brightness(0.95); }
    .actions button:focus-visible, .close:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
    .spinner { display: inline-block; width: 12px; height: 12px; margin-right: 8px; border: 2px solid var(--border); border-top-color: var(--primary); border-radius: 50%; animation: spin 0.8s linear infinite; vertical-align: -2px; }
    @keyframes spin { to { transform: rotate(360deg); } }
  `;

  let host = null;
  let shadow = null;
  let currentRun = 0;

  function onKeydown(event) {
    if (event.key === 'Escape') closePanel();
  }

  function closePanel() {
    currentRun += 1;
    if (host) host.remove();
    host = null;
    shadow = null;
    document.removeEventListener('keydown', onKeydown, true);
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** Shows the panel with fresh content. Server text only ever goes through textContent. */
  function showPanel(fill) {
    if (!host) {
      host = document.createElement('div');
      // A closed shadow root keeps page styles out and page scripts away from the panel's nodes.
      shadow = host.attachShadow({ mode: 'closed' });
      document.documentElement.appendChild(host);
      document.addEventListener('keydown', onKeydown, true);
    }
    while (shadow.firstChild) shadow.removeChild(shadow.firstChild);
    shadow.appendChild(element('style', '', STYLE));
    const panel = element('div', 'panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'AI detector');
    const head = element('div', 'head');
    head.appendChild(element('div', 'title', 'AI detector'));
    const close = element('button', 'close', '×');
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', closePanel);
    head.appendChild(close);
    panel.appendChild(head);
    fill(panel);
    shadow.appendChild(panel);
  }

  function addActions(panel, buttons) {
    if (!buttons.length) return;
    const row = element('div', 'actions');
    buttons.forEach((button) => {
      const node = element('button', button.primary ? 'primary' : '', button.label);
      node.addEventListener('click', button.onClick);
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

  function openWebDetector(text) {
    GM_setClipboard(text, 'text');
    GM_openInTab(DETECTOR_URL, { active: true, insert: true });
    showMessage(
      'Copied the selected text. Paste it into the AI detector in the new tab.',
      'To see results here instead, choose "Set API key" in the userscript menu.'
    );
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
        buttons.push({
          label: 'Try again',
          primary: true,
          onClick: () => runCheck(job.text, outcome.retry === 'same' ? job.idempotencyKey : newIdempotencyKey(crypto)),
        });
      }
      if (outcome.offerCredits) buttons.push({ label: 'Buy API credits', primary: !outcome.retry, onClick: () => GM_openInTab(ACCOUNT_API_URL, { active: true, insert: true }) });
      if (outcome.offerWebDetector) buttons.push({ label: 'Use the free web detector', onClick: () => openWebDetector(job.text) });
      addActions(panel, buttons);
    });
  }

  function runCheck(text, idempotencyKey) {
    const apiKey = GM_getValue(API_KEY_STORAGE, '');
    if (!apiKey) {
      openWebDetector(text);
      return;
    }
    const run = ++currentRun;
    const job = { text: text, idempotencyKey: idempotencyKey };
    showPanel((panel) => {
      const line = element('p', 'muted');
      line.appendChild(element('span', 'spinner'));
      line.appendChild(document.createTextNode('Checking the selected text…'));
      panel.appendChild(line);
    });
    checkText(GM_xmlhttpRequest, { baseUrl: SITE, apiKey: apiKey, text: text, idempotencyKey: idempotencyKey }, Date.now)
      .then((outcome) => {
        // Ignore answers for a check the user closed or replaced with a newer one.
        if (run === currentRun) renderOutcome(outcome, job);
      });
  }

  function checkSelection() {
    const text = readSelection(document);
    if (text === null) {
      showMessage('Text in password fields is never sent. Select other text and try again.');
      return;
    }
    if (!text.trim()) {
      showMessage('Select some text on the page first, then choose "Check selected text for AI" again.');
      return;
    }
    runCheck(text, newIdempotencyKey(crypto));
  }

  function setApiKey() {
    const entered = window.prompt('Paste your AI Checker Humanizer API key (it starts with ach_live_). It is saved in your userscript manager and only sent to aicheckerhumanizer.com.');
    if (entered === null) return;
    const key = entered.trim();
    if (!key) return;
    if (!API_KEY_PATTERN.test(key)) {
      showMessage('That doesn\'t look like an AI Checker Humanizer API key. Keys start with ach_live_ followed by 32 letters and numbers.');
      return;
    }
    GM_setValue(API_KEY_STORAGE, key);
    showMessage('API key saved. Select text and choose "Check selected text for AI" to see results here.');
  }

  function removeApiKey() {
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
