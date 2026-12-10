'use strict';

// Runs the whole userscript (menu commands, panel, retry button) in a VM with a small fake DOM
// and fake GM_ functions, the way a userscript manager would load it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { TEXT, detectResult, apiError, ok } = require('./helpers');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'ai-detector-selected-text.user.js'), 'utf8');
const KEY_A = 'ach_live_' + 'a'.repeat(32);
const KEY_B = 'ach_live_' + 'b'.repeat(32);

class FakeNode {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.parent = null;
    this.listeners = {};
    this.attributes = {};
    this.className = '';
    this.ownText = '';
  }
  get firstChild() { return this.children[0] || null; }
  set textContent(value) { this.children = []; this.ownText = String(value); }
  get textContent() { return this.ownText + this.children.map((child) => child.textContent).join(''); }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  removeChild(child) { this.children = this.children.filter((node) => node !== child); child.parent = null; return child; }
  remove() { if (this.parent) this.parent.removeChild(this); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, listener) { (this.listeners[type] = this.listeners[type] || []).push(listener); }
  removeEventListener(type, listener) { this.listeners[type] = (this.listeners[type] || []).filter((item) => item !== listener); }
  attachShadow() { this.shadow = new FakeNode('#shadow-root'); return this.shadow; }
  get isConnected() { let node = this; while (node.parent) node = node.parent; return node.tagName === 'HTML'; }
  // `hidden` stands in for anything that takes a node off screen, such as a dialog the page has closed.
  getClientRects() { return this.hidden ? [] : [{}]; }
  dispatch(type, event) {
    const full = Object.assign({ preventDefault() {}, stopPropagation() {} }, event);
    (this.listeners[type] || []).forEach((listener) => listener(full));
  }
}

/** Text of a node and its descendants, including closed shadow roots (which textContent skips). */
function allText(node) {
  return node.ownText + node.children.map(allText).join('') + (node.shadow ? allText(node.shadow) : '');
}

function findAll(node, predicate, found) {
  found = found || [];
  if (predicate(node)) found.push(node);
  node.children.forEach((child) => findAll(child, predicate, found));
  if (node.shadow) findAll(node.shadow, predicate, found);
  return found;
}

function load(options) {
  const store = (options && options.store) || {};
  if (options && options.apiKey) store.apiKey = options.apiKey;
  const requests = [];
  const keyReads = [];
  const menu = {};
  const opened = [];
  const clipboard = [];
  const heldClipboard = [];
  let selection = TEXT;
  let promptAnswer = null;
  let clock = Date.parse('2026-12-10T12:00:00Z');
  const root = new FakeNode('HTML');
  const document = new FakeNode('#document');
  document.documentElement = root;
  document.activeElement = new FakeNode('BODY');
  document.createElement = (tag) => new FakeNode(tag.toUpperCase());
  document.querySelector = () => null;
  document.createTextNode = (text) => { const node = new FakeNode('#text'); node.textContent = text; return node; };
  document.defaultView = { getSelection: () => ({ toString: () => selection }) };
  const FakeDate = { now: () => clock, parse: Date.parse };
  const context = {
    GM_info: (options && options.info) || { sandboxMode: 'dom' },
    GM_getValue: (key, fallback) => { keyReads.push(key); return key in store ? store[key] : fallback; },
    GM_setValue: (key, value) => { store[key] = value; },
    GM_deleteValue: (key) => { delete store[key]; },
    GM_listValues: () => Object.keys(store),
    GM_registerMenuCommand: (name, callback) => { menu[name] = callback; },
    GM_openInTab: (url) => opened.push(url),
    GM_setClipboard: (text, type, done) => {
      clipboard.push(text);
      if (options && options.holdClipboard) heldClipboard.push(done);
      else if (done) done();
    },
    GM_xmlhttpRequest: (details) => { requests.push(details); return { abort() {} }; },
    document,
    window: { prompt: () => promptAnswer },
    Date: FakeDate,
    // Unanswered requests keep a 75-second deadline timer; don't let it hold the test run open.
    setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
    clearTimeout,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Array,
    Uint8Array,
    Object,
  };
  vm.runInNewContext(SOURCE, context);
  const text = () => allText(root);
  return {
    store, requests, keyReads, menu, opened, clipboard, text, document,
    select(value) { selection = value; },
    releaseClipboard() { heldClipboard.splice(0).forEach((done) => done()); },
    answerPrompt(value) { promptAnswer = value; },
    advance(ms) { clock += ms; },
    button(label) {
      const [node] = findAll(root, (item) => item.tagName === 'BUTTON' && allText(item) === label);
      assert.ok(node, 'no "' + label + '" button in: ' + text());
      return node;
    },
    async fail(index) {
      requests[index].onerror();
      await new Promise((resolve) => setImmediate(resolve));
    },
    async reply(index, response) {
      requests[index].onload(response);
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const CHECK = 'Check selected text for AI';

test('registers the three menu commands', () => {
  const page = load();
  assert.deepEqual(Object.keys(page.menu), [CHECK, 'Set API key', 'Remove API key']);
});

test('without a key, copies the selection and opens the web detector', () => {
  const page = load();
  page.menu[CHECK]();
  assert.deepEqual(page.clipboard, [TEXT]);
  assert.deepEqual(page.opened, ['https://aicheckerhumanizer.com/ai-detector']);
  assert.equal(page.requests.length, 0);
  assert.match(page.text(), /Paste it into the AI detector/);
});

test('with a key, shows the score and flagged sentences', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  assert.match(page.text(), /Checking the selected text/);
  assert.equal(page.requests[0].headers.Authorization, 'Bearer ' + KEY_A);
  await page.reply(0, ok(detectResult()));
  assert.match(page.text(), /100AI score out of 100/);
  assert.match(page.text(), /Likely AI sentences \(1\)/);
});

test('running the command again on the same text while a check is pending sends no second request', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  page.menu[CHECK]();
  assert.equal(page.requests.length, 1);
  await page.reply(0, ok(detectResult()));
  assert.match(page.text(), /Likely AI-written/);
  page.select('Different text to check now.');
  page.menu[CHECK]();
  assert.equal(page.requests.length, 2);
});

test('a late answer does not replace a newer panel message', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  page.menu['Remove API key']();
  await page.reply(0, apiError(503, 'detection_unavailable', { retryAfter: 5 }));
  assert.match(page.text(), /API key removed/);
  assert.doesNotMatch(page.text(), /Try again/);
});

test('Try again resends with the same key and request ID', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  await page.reply(0, apiError(503, 'detection_unavailable', { retryAfter: 5 }));
  page.advance(5000);
  page.button('Try again').dispatch('click');
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].headers['Idempotency-Key'], page.requests[0].headers['Idempotency-Key']);
  assert.equal(page.requests[1].headers.Authorization, 'Bearer ' + KEY_A);
  assert.equal(page.requests[1].data, page.requests[0].data);
  await page.reply(1, ok(detectResult({ replayed: true })));
  assert.match(page.text(), /Saved result, no new charge/);
});

test('Try again refuses to reuse the request ID with a different API key', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  await page.reply(0, apiError(503, 'detection_unavailable', { retryAfter: 5 }));
  const retry = page.button('Try again');
  page.answerPrompt(KEY_B);
  page.menu['Set API key']();
  retry.dispatch('click');
  assert.equal(page.requests.length, 1);
  assert.match(page.text(), /API key changed/);
});

test('Try again refuses to reuse a request ID older than the replay window', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  await page.fail(0);
  page.advance(24 * 60 * 60 * 1000);
  page.button('Try again').dispatch('click');
  assert.equal(page.requests.length, 1);
  assert.match(page.text(), /too old to retry/);
});

test('a no-verdict retry starts a new check with a new request ID', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  await page.reply(0, ok(detectResult({ score: null, verdict: null, reason: 'too_many_unscored', creditsCharged: 0 })));
  page.button('Try again').dispatch('click');
  assert.equal(page.requests.length, 2);
  assert.notEqual(page.requests[1].headers['Idempotency-Key'], page.requests[0].headers['Idempotency-Key']);
});

test('a rejected key offers the web detector', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  await page.reply(0, apiError(401, 'unauthorized'));
  page.button('Use the free web detector').dispatch('click');
  assert.deepEqual(page.clipboard, [TEXT]);
  assert.deepEqual(page.opened, ['https://aicheckerhumanizer.com/ai-detector']);
});

test('Set API key rejects text that is not a key', () => {
  const page = load();
  page.answerPrompt('sk-not-ours');
  page.menu['Set API key']();
  assert.equal(page.store.apiKey, undefined);
  assert.match(page.text(), /doesn't look like/);
});

test('Escape closes the panel', () => {
  const page = load();
  page.menu[CHECK]();
  assert.ok(page.text().length > 0);
  page.document.dispatch('keydown', { key: 'Escape' });
  assert.equal(page.text(), '');
});

test('A, then B, then A again while both are pending reuses the request for A', async () => {
  const page = load({ apiKey: KEY_A });
  page.select('Text A.');
  page.menu[CHECK]();
  page.select('Text B.');
  page.menu[CHECK]();
  page.select('Text A.');
  page.menu[CHECK]();
  assert.equal(page.requests.length, 2);
  await page.reply(0, ok(detectResult()));
  assert.match(page.text(), /Likely AI-written/);
});

test('after a network failure, checking the same text again reuses the request ID', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  await page.fail(0);
  page.document.dispatch('keydown', { key: 'Escape' });
  page.menu[CHECK]();
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].headers['Idempotency-Key'], page.requests[0].headers['Idempotency-Key']);
  await page.reply(1, ok(detectResult({ replayed: true })));
  // Within the replay window, checking it again asks for the saved result under the same ID (no new charge).
  page.menu[CHECK]();
  assert.equal(page.requests.length, 3);
  assert.equal(page.requests[2].headers['Idempotency-Key'], page.requests[0].headers['Idempotency-Key']);
});

test('Try again waits for Retry-After', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  await page.reply(0, apiError(429, 'rate_limited', { retryAfter: 30 }));
  const retry = page.button('Try again');
  assert.equal(retry.disabled, true);
  retry.dispatch('click');
  assert.equal(page.requests.length, 1);
  // Reopening the same text during the wait shows the answer again with the button still locked.
  page.document.dispatch('keydown', { key: 'Escape' });
  page.menu[CHECK]();
  assert.equal(page.requests.length, 1);
  assert.match(page.text(), /hourly request limit/);
  assert.equal(page.button('Try again').disabled, true);
  page.advance(31 * 1000);
  page.menu[CHECK]();
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].headers['Idempotency-Key'], page.requests[0].headers['Idempotency-Key']);
});

test('when the manager runs the script in the page context, the API key is never asked for or used', () => {
  const page = load({ apiKey: KEY_A, info: { sandboxMode: 'raw' } });
  page.answerPrompt(KEY_B);
  page.menu['Set API key']();
  assert.equal(page.store.apiKey, KEY_A);
  assert.match(page.text(), /page could read an API key/);
  page.menu[CHECK]();
  assert.equal(page.requests.length, 0);
  assert.deepEqual(page.opened, ['https://aicheckerhumanizer.com/ai-detector']);
  page.menu['Remove API key']();
  assert.deepEqual(page.keyReads, [], 'the saved key must not be read in the page context');
});

test('Violentmonkey content mode counts as isolated', async () => {
  const page = load({ apiKey: KEY_A, info: { injectInto: 'content' } });
  page.menu[CHECK]();
  assert.equal(page.requests.length, 1);
});

test('an answer that arrived after the panel was closed is fetched again with the same request ID', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  page.document.dispatch('keydown', { key: 'Escape' });
  await page.reply(0, ok(detectResult()));
  assert.equal(page.text(), '');
  page.menu[CHECK]();
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].headers['Idempotency-Key'], page.requests[0].headers['Idempotency-Key']);
  await page.reply(1, ok(detectResult({ replayed: true })));
  assert.match(page.text(), /Saved result, no new charge/);
});

test('the request ID survives a page reload, and the saved IDs hold neither the text nor the key', async () => {
  const store = {};
  const first = load({ apiKey: KEY_A, store });
  first.menu[CHECK]();
  await first.fail(0);
  const second = load({ store });
  second.menu[CHECK]();
  assert.equal(second.requests[0].headers['Idempotency-Key'], first.requests[0].headers['Idempotency-Key']);
  const savedNames = Object.keys(store).filter((name) => name.startsWith('requestId:'));
  assert.equal(savedNames.length, 1);
  const saved = JSON.stringify(savedNames) + JSON.stringify(savedNames.map((name) => store[name]));
  assert.ok(!saved.includes(KEY_A) && !saved.includes('Remote work'));
});

test('saving the same key again keeps the request ID for a pending retry', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  await page.fail(0);
  page.answerPrompt(KEY_A);
  page.menu['Set API key']();
  page.menu[CHECK]();
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].headers['Idempotency-Key'], page.requests[0].headers['Idempotency-Key']);
});

test('saving a new key forgets unsettled checks made with the old one', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  await page.fail(0);
  page.answerPrompt(KEY_B);
  page.menu['Set API key']();
  page.menu[CHECK]();
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].headers.Authorization, 'Bearer ' + KEY_B);
  assert.notEqual(page.requests[1].headers['Idempotency-Key'], page.requests[0].headers['Idempotency-Key']);
});

test('a reload during Retry-After still waits', async () => {
  const store = {};
  const first = load({ apiKey: KEY_A, store });
  first.menu[CHECK]();
  await first.reply(0, apiError(429, 'rate_limited', { retryAfter: 600 }));
  const reloaded = load({ store });
  reloaded.menu[CHECK]();
  assert.equal(reloaded.requests.length, 0);
  assert.match(reloaded.text(), /check this text again in 10 minutes/);
  reloaded.advance(601 * 1000);
  reloaded.menu[CHECK]();
  assert.equal(reloaded.requests.length, 1);
  assert.equal(reloaded.requests[0].headers['Idempotency-Key'], first.requests[0].headers['Idempotency-Key']);
});

test('two tabs checking different text keep both request IDs', async () => {
  const store = { apiKey: KEY_A };
  const tabOne = load({ store });
  const tabTwo = load({ store });
  tabOne.select('Text in the first tab.');
  tabTwo.select('Text in the second tab.');
  tabOne.menu[CHECK]();
  tabTwo.menu[CHECK]();
  assert.equal(Object.keys(store).filter((name) => name.startsWith('requestId:')).length, 2);
});

test('two tabs whose storage has not synced yet send the same request ID for the same text', () => {
  const tabOne = load({ apiKey: KEY_A });
  const tabTwo = load({ apiKey: KEY_A });
  tabOne.menu[CHECK]();
  tabTwo.menu[CHECK]();
  const id = tabOne.requests[0].headers['Idempotency-Key'];
  assert.equal(tabTwo.requests[0].headers['Idempotency-Key'], id);
  assert.match(id, /^[\x21-\x7e]{1,128}$/);
});

test('after a no-verdict answer, every tab moves on to the same next request ID', async () => {
  const store = {};
  const tabOne = load({ apiKey: KEY_A, store });
  tabOne.menu[CHECK]();
  await tabOne.reply(0, ok(detectResult({ score: null, verdict: null, reason: 'too_many_unscored', creditsCharged: 0 })));
  const tabTwo = load({ store });
  tabTwo.menu[CHECK]();
  tabOne.button('Try again').dispatch('click');
  assert.notEqual(tabTwo.requests[0].headers['Idempotency-Key'], tabOne.requests[0].headers['Idempotency-Key']);
  assert.equal(tabOne.requests[1].headers['Idempotency-Key'], tabTwo.requests[0].headers['Idempotency-Key']);
});

test('a late clipboard confirmation does not replace a newer panel message', () => {
  const page = load({ holdClipboard: true });
  page.menu[CHECK]();
  page.answerPrompt(KEY_A);
  page.menu['Set API key']();
  page.releaseClipboard();
  assert.match(page.text(), /API key saved/);
  assert.deepEqual(page.opened, ['https://aicheckerhumanizer.com/ai-detector']);
});

const HOUR = 3600 * 1000;
const savedRecord = (store) => Object.entries(store).find(([name]) => name.startsWith('requestId:'))[1];

test('after the replay window, the same text gets a new request ID whose retry window starts then', async () => {
  const store = {};
  const first = load({ apiKey: KEY_A, store });
  first.menu[CHECK]();
  await first.reply(0, ok(detectResult()));
  const firstId = first.requests[0].headers['Idempotency-Key'];
  const later = load({ store });
  later.advance(23.5 * HOUR);
  later.menu[CHECK]();
  // The API may still remember the first ID for another half hour, so it must not be reused here.
  const laterId = later.requests[0].headers['Idempotency-Key'];
  assert.notEqual(laterId, firstId);
  await later.fail(0);
  later.advance(HOUR);
  later.button('Try again').dispatch('click');
  assert.equal(later.requests[1].headers['Idempotency-Key'], laterId);
  // The new ID's window counts from when it was saved, not from a later check that reused it.
  later.advance(23 * HOUR);
  later.menu[CHECK]();
  assert.notEqual(later.requests[2].headers['Idempotency-Key'], laterId);
});

test('a saved request ID is reused with its original time inside the replay window', async () => {
  const store = {};
  const first = load({ apiKey: KEY_A, store });
  first.menu[CHECK]();
  await first.fail(0);
  const firstAt = savedRecord(store).at;
  const reloaded = load({ store });
  reloaded.advance(22 * HOUR);
  reloaded.menu[CHECK]();
  assert.equal(reloaded.requests[0].headers['Idempotency-Key'], first.requests[0].headers['Idempotency-Key']);
  await reloaded.fail(0);
  assert.equal(savedRecord(store).at, firstAt);
  reloaded.advance(2 * HOUR);
  reloaded.button('Try again').dispatch('click');
  assert.equal(reloaded.requests.length, 1);
  assert.match(reloaded.text(), /too old to retry/);
});

test('saved request records are removed once the API can no longer hold their IDs', async () => {
  const store = {};
  const first = load({ apiKey: KEY_A, store });
  first.menu[CHECK]();
  await first.reply(0, ok(detectResult()));
  const later = load({ store });
  later.select('Some other text.');
  later.advance(49 * HOUR);
  later.menu[CHECK]();
  assert.equal(Object.keys(store).filter((name) => name.startsWith('requestId:')).length, 1);
});

test('Escape that closes the panel is not passed on to the page', () => {
  const page = load();
  page.menu[CHECK]();
  let prevented = false;
  let stopped = false;
  page.document.dispatch('keydown', { key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
  assert.ok(prevented && stopped);
  assert.equal(page.text(), '');
});

test('removing and adding back the same key keeps the request ID of a check that may have gone through', async () => {
  const page = load({ apiKey: KEY_A });
  page.menu[CHECK]();
  page.menu['Remove API key']();
  await page.fail(0);
  page.answerPrompt(KEY_A);
  page.menu['Set API key']();
  page.menu[CHECK]();
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].headers['Idempotency-Key'], page.requests[0].headers['Idempotency-Key']);
});

test('a fresh retry waits for a Retry-After that another tab saved for the next request ID', async () => {
  const store = {};
  const tabOne = load({ apiKey: KEY_A, store });
  tabOne.menu[CHECK]();
  await tabOne.reply(0, ok(detectResult({ score: null, verdict: null, reason: 'too_many_unscored', creditsCharged: 0 })));
  const tabTwo = load({ store });
  tabTwo.menu[CHECK]();
  await tabTwo.reply(0, apiError(429, 'rate_limited', { retryAfter: 600 }));
  tabOne.button('Try again').dispatch('click');
  assert.equal(tabOne.requests.length, 1);
  assert.match(tabOne.text(), /check this text again in 10 minutes/);
});

test('Escape is left to the page while the panel is hidden', () => {
  const page = load();
  page.menu[CHECK]();
  const [host] = findAll(page.document.documentElement, (node) => Boolean(node.shadow));
  host.hidden = true;
  let prevented = false;
  page.document.dispatch('keydown', { key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  host.hidden = false;
  assert.ok(page.text().length > 0);
});

test('a late failure keeps a later Retry-After deadline saved by another tab', async () => {
  const store = {};
  const tabOne = load({ apiKey: KEY_A, store });
  const tabTwo = load({ store });
  tabOne.menu[CHECK]();
  tabTwo.menu[CHECK]();
  await tabTwo.reply(0, apiError(429, 'rate_limited', { retryAfter: 600 }));
  await tabOne.fail(0);
  const reloaded = load({ store });
  reloaded.menu[CHECK]();
  assert.equal(reloaded.requests.length, 0);
  assert.match(reloaded.text(), /check this text again in 10 minutes/);
});
