'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const core = require('../ai-detector-selected-text.user.js');
const { TEXT, SENTENCES, detectResult, apiError, ok, gmRequest, fakeApi } = require('./helpers');

const SCRIPT_PATH = path.join(__dirname, '..', 'ai-detector-selected-text.user.js');
const NOW = Date.parse('2026-12-10T12:00:00Z');
const interpret = (response, text) => core.interpretResponse(response, text === undefined ? TEXT : text, NOW);

test.describe('metadata block', () => {
  const source = fs.readFileSync(SCRIPT_PATH, 'utf8');
  const block = /\/\/ ==UserScript==([\s\S]*?)\/\/ ==\/UserScript==/.exec(source)[1];
  const meta = (key) => [...block.matchAll(new RegExp('^// @' + key + '\\s+(.+)$', 'gm'))].map((match) => match[1].trim());

  test('declares what OpenUserJS requires and the membership antifeature', () => {
    assert.deepEqual(meta('license'), ['MIT']);
    assert.equal(meta('name').length, 1);
    assert.match(meta('version')[0], /^\d+\.\d+\.\d+$/);
    assert.deepEqual(meta('connect'), ['aicheckerhumanizer.com']);
    assert.equal(meta('antifeature').length, 1);
    assert.match(meta('antifeature')[0], /^membership /);
  });

  test('grants exactly the GM_ functions the code calls', () => {
    const code = source.slice(source.indexOf('// ==/UserScript=='));
    const used = new Set([...code.replace(/\/\* globals[^*]*\*\//, '').matchAll(/\b(GM_\w+)\s*\(/g)].map((match) => match[1]));
    used.add('GM_xmlhttpRequest'); // passed as a value, not called directly
    assert.deepEqual(new Set(meta('grant')), used);
  });
});

test.describe('readSelection', () => {
  const pageSelection = (text) => ({ getSelection: () => ({ toString: () => text }) });

  test('reads the page selection', () => {
    assert.equal(core.readSelection({ activeElement: { tagName: 'BODY' }, defaultView: pageSelection('picked text') }), 'picked text');
  });

  test('reads the selection inside a focused textarea, including one in a shadow root', () => {
    const textarea = { tagName: 'TEXTAREA', value: 'hello brave new world', selectionStart: 6, selectionEnd: 15 };
    const shadowHost = { tagName: 'MY-EDITOR', shadowRoot: { activeElement: textarea } };
    assert.equal(core.readSelection({ activeElement: shadowHost, defaultView: pageSelection('') }), 'brave new');
  });

  test('never reads a password field', () => {
    const password = { tagName: 'INPUT', type: 'password', value: 'hunter2', selectionStart: 0, selectionEnd: 7 };
    assert.equal(core.readSelection({ activeElement: password, defaultView: pageSelection('other') }), null);
  });

  test('falls back to the page selection when a field has no selection API', () => {
    const email = { tagName: 'INPUT', type: 'email', value: 'a@b.c' };
    Object.defineProperty(email, 'selectionStart', { get() { throw new Error('InvalidStateError'); } });
    assert.equal(core.readSelection({ activeElement: email, defaultView: pageSelection('page text') }), 'page text');
  });
});

test('idempotency keys are UUID v4 and valid for the API header', () => {
  const key = core.newIdempotencyKey(webcrypto);
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(key, core.newIdempotencyKey(webcrypto));
});

test('isolation check accepts only the isolated modes the managers report', () => {
  assert.equal(core.isolatedFromPage({ sandboxMode: 'dom' }), true);
  assert.equal(core.isolatedFromPage({ injectInto: 'content' }), true);
  assert.equal(core.isolatedFromPage({ sandboxMode: 'js' }), false);
  assert.equal(core.isolatedFromPage({ sandboxMode: 'raw' }), false);
  assert.equal(core.isolatedFromPage({ injectInto: 'page' }), false);
  assert.equal(core.isolatedFromPage({}), false);
  assert.equal(core.isolatedFromPage(null), false);
});

test('fingerprints are stable and differ for different input', () => {
  assert.equal(core.fingerprint('a\nb'), core.fingerprint('a\nb'));
  assert.notEqual(core.fingerprint('key\ntext one'), core.fingerprint('key\ntext two'));
});

test('API key format matches the keys the site issues', () => {
  assert.ok(core.API_KEY_PATTERN.test('ach_live_' + 'Ab3'.repeat(10) + 'xy'));
  assert.ok(!core.API_KEY_PATTERN.test('ach_live_short'));
  assert.ok(!core.API_KEY_PATTERN.test('sk-' + 'a'.repeat(32)));
});

test.describe('interpretResponse: results', () => {
  test('a verdict with sentence colors lists AI and suspicious sentences', () => {
    const outcome = interpret(ok(detectResult()));
    assert.equal(outcome.type, 'result');
    assert.equal(outcome.score, 100);
    assert.equal(outcome.tone, 'ai');
    assert.deepEqual(outcome.verdictLines, ['Likely AI-written']);
    assert.equal(outcome.sentenceLevel, true);
    assert.deepEqual(outcome.aiSentences, [SENTENCES[0]]);
    assert.deepEqual(outcome.suspiciousSentences, [SENTENCES[2]]);
    assert.equal(outcome.credits, '207 credits used. 4,793 left.');
  });

  test('a replay without sentence text slices the submitted text', () => {
    const body = detectResult({ replayed: true });
    body.sentences = body.sentences.map((sentence) => Object.assign({}, sentence, { text: null }));
    const outcome = interpret(ok(body));
    assert.deepEqual(outcome.aiSentences, [SENTENCES[0]]);
    assert.equal(outcome.credits, 'Saved result, no new charge. 4,793 credits left.');
  });

  test('per-language verdicts get one line each; whole-text languages show no sentence lists', () => {
    const outcome = interpret(ok(detectResult({
      score: 41,
      verdict: { basis: 'per_language', parts: [{ language: 'es', words: 400, label: 'mixed' }, { language: 'fr', words: 250, label: 'likely_human' }] },
      languages: [
        { language: 'es', sentenceLevel: false, supportedWords: 400, scoredWords: 400, score: 55, label: 'mixed' },
        { language: 'fr', sentenceLevel: false, supportedWords: 250, scoredWords: 250, score: 12, label: 'likely_human' },
      ],
      sentences: [{ start: 0, end: 10, text: 'Hola mundo', language: 'es', words: 2, score: null, color: null }],
    })));
    assert.deepEqual(outcome.verdictLines, ['Spanish (400 words): Mixed', 'French (250 words): Likely human-written']);
    assert.equal(outcome.tone, 'neutral');
    assert.equal(outcome.sentenceLevel, false);
  });

  test('no verdict: too short is final, too many unscored retries with a new key', () => {
    const short = interpret(ok(detectResult({ score: null, verdict: null, reason: 'too_short', sentences: [], languages: [], creditsCharged: 0 })));
    assert.equal(short.type, 'notice');
    assert.equal(short.retry, null);
    assert.match(short.message, /150 words/);
    const unscored = interpret(ok(detectResult({ score: null, verdict: null, reason: 'too_many_unscored', creditsCharged: 0 })));
    assert.equal(unscored.retry, 'new');
    const mixed = interpret(ok(detectResult({ score: null, verdict: null, reason: 'no_language_long_enough', creditsCharged: 0 })));
    assert.equal(mixed.retry, null);
  });

  test('a malformed verdict is treated as an unexpected response', () => {
    const outcome = interpret(ok(detectResult({ verdict: { basis: 'per_language', parts: [null] } })));
    assert.equal(outcome.type, 'error');
    assert.equal(outcome.retry, 'same');
    assert.equal(interpret(ok(detectResult({ verdict: 'likely_ai' }))).retry, 'same');
  });

  test('a 200 without score and verdict is retried with the same key', () => {
    assert.equal(interpret(ok({ hello: 'world' })).retry, 'same');
    assert.equal(interpret({ status: 200, responseText: '<html>', responseHeaders: '' }).retry, 'same');
  });
});

test.describe('interpretResponse: errors', () => {
  test('401 asks for a new key and offers the web detector', () => {
    const outcome = interpret(apiError(401, 'unauthorized'));
    assert.equal(outcome.retry, null);
    assert.equal(outcome.offerWebDetector, true);
  });

  test('402 shows credits needed and remaining', () => {
    const outcome = interpret(apiError(402, 'insufficient_credits', { creditsRemaining: 120, creditsNeeded: 2400 }));
    assert.match(outcome.message, /needs 2,400 and you have 120/);
    assert.equal(outcome.offerCredits, true);
    assert.equal(outcome.offerWebDetector, true);
    assert.equal(outcome.retry, null);
  });

  test('402 with a pending auto top-up retries with the same key after Retry-After', () => {
    const outcome = interpret(apiError(402, 'insufficient_credits', { creditsRemaining: 0, creditsNeeded: 300, autoTopUp: 'pending', retryAfter: 15 }));
    assert.equal(outcome.retry, 'same');
    assert.equal(outcome.retryAfter, 15);
    assert.match(outcome.message, /15 seconds/);
  });

  test('402 trial paused', () => {
    assert.match(interpret(apiError(402, 'trial_paused', { creditsRemaining: 0, creditsNeeded: 300 })).message, /trial credits are paused/);
  });

  test('413 reports the word count and limit', () => {
    const outcome = interpret(apiError(413, 'too_long', { maxWords: 10000, words: 12345, chars: 80000 }));
    assert.match(outcome.message, /12,345 words.*10,000 words/);
    assert.equal(outcome.retry, null);
  });

  test('413 for too many characters reports the character limit', () => {
    const outcome = interpret(apiError(413, 'too_long', { maxWords: 10000, words: 900, chars: 95000 }));
    assert.match(outcome.message, /95,000 characters.*80,000 characters/);
  });

  test('422 unsupported language', () => {
    assert.match(interpret(apiError(422, 'language_unsupported')).message, /English, Spanish, Portuguese or French/);
  });

  test('422 idempotency conflict starts over with a new key', () => {
    assert.equal(interpret(apiError(422, 'idempotency_conflict')).retry, 'new');
  });

  test('429 uses the Retry-After header first, then the body', () => {
    const hourly = interpret(apiError(429, 'rate_limited', { retryAfter: 1800 }));
    assert.equal(hourly.retryAfter, 1800);
    assert.match(hourly.message, /hourly request limit.*30 minutes/);
    assert.equal(hourly.retry, 'same');
    const concurrent = apiError(429, 'rate_limited', { retryAfter: 2, reason: 'too_many_concurrent' });
    concurrent.responseHeaders = 'retry-after: 3\r\n';
    const outcome = interpret(concurrent);
    assert.equal(outcome.retryAfter, 3);
    assert.match(outcome.message, /Too many checks are running/);
  });

  test('Retry-After as an HTTP date', () => {
    assert.equal(core.retryAfterSeconds('Retry-After: Thu, 10 Dec 2026 12:01:00 GMT', null, NOW), 60);
  });

  test('429 api paused shows the server message without a retry button', () => {
    const outcome = interpret(apiError(429, 'api_paused', { retryAfter: 40000 }));
    assert.equal(outcome.message, 'Server message for api_paused.');
    assert.equal(outcome.retry, null);
  });

  test('409 in progress and 503 retry with the same key', () => {
    assert.equal(interpret(apiError(409, 'in_progress', { retryAfter: 2 })).retry, 'same');
    for (const code of ['capacity', 'detection_unavailable', 'unavailable']) {
      const outcome = interpret(apiError(503, code, { retryAfter: 5 }));
      assert.equal(outcome.retry, 'same');
      assert.match(outcome.message, /5 seconds/);
    }
  });

  test('a 429 without a JSON body waits for Retry-After and keeps the key', () => {
    const outcome = interpret({ status: 429, responseText: 'Too Many Requests', responseHeaders: 'retry-after: 20\r\n' });
    assert.equal(outcome.retry, 'same');
    assert.equal(outcome.retryAfter, 20);
  });

  test('a gateway error page without JSON retries with the same key', () => {
    const outcome = interpret({ status: 504, responseText: '<html>Gateway Timeout</html>', responseHeaders: 'content-type: text/html\r\n' });
    assert.equal(outcome.retry, 'same');
    assert.match(outcome.message, /HTTP 504/);
  });

  test('network errors and timeouts retry with the same key', () => {
    assert.equal(interpret({ networkError: true }).retry, 'same');
    assert.match(interpret({ networkError: true, timedOut: true }).message, /may still have gone through/);
  });

  test('400 shows the server message', () => {
    assert.equal(interpret(apiError(400, 'bad_request', { field: 'text' })).message, 'Server message for bad_request.');
  });
});

test.describe('against a fake API server', () => {
  test('sends the key, JSON body and idempotency key; a retry reuses the key and gets the result', async () => {
    const api = await fakeApi([apiError(503, 'detection_unavailable', { retryAfter: 5 }), ok(detectResult())]);
    try {
      const options = { baseUrl: api.baseUrl, apiKey: 'ach_live_' + 'a'.repeat(32), text: TEXT, idempotencyKey: core.newIdempotencyKey(webcrypto) };
      const first = await core.checkText(gmRequest, options, () => NOW);
      assert.equal(first.retry, 'same');
      assert.equal(first.retryAfter, 5);
      const second = await core.checkText(gmRequest, options, () => NOW);
      assert.equal(second.type, 'result');
      assert.equal(api.requests.length, 2);
      for (const request of api.requests) {
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/api/v1/detect');
        assert.equal(request.headers.authorization, 'Bearer ' + options.apiKey);
        assert.equal(request.headers['content-type'], 'application/json');
        assert.equal(request.headers['idempotency-key'], options.idempotencyKey);
        assert.deepEqual(JSON.parse(request.body), { text: TEXT });
      }
    } finally {
      await api.close();
    }
  });

  test('a transport that throws ends as a network error instead of hanging', async () => {
    const outcome = await core.checkText(() => { throw new Error('blocked'); }, { baseUrl: 'x', apiKey: 'k', text: 'x', idempotencyKey: 'id-1' }, () => NOW);
    assert.equal(outcome.retry, 'same');
  });

  test('our own deadline fires when the transport never calls back', async () => {
    let aborted = false;
    const outcome = await core.checkText(() => ({ abort() { aborted = true; } }), { baseUrl: 'x', apiKey: 'k', text: 'x', idempotencyKey: 'id-1', timeoutMs: 1 }, () => NOW);
    assert.match(outcome.message, /No answer/);
    assert.ok(aborted);
  });

  test('a request that never answers ends as a timeout that keeps the key', async () => {
    const api = await fakeApi([{ hang: true }]);
    try {
      const outcome = await core.checkText(gmRequest, { baseUrl: api.baseUrl, apiKey: 'k', text: 'x', idempotencyKey: 'id-1', timeoutMs: 200 }, () => NOW);
      assert.equal(outcome.retry, 'same');
      assert.match(outcome.message, /No answer/);
    } finally {
      await api.close();
    }
  });
});
