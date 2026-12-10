'use strict';

const http = require('node:http');

// Response bodies follow the live API: site/lib/server/api/http.ts (errors) and detect.ts (results).
const SENTENCES = [
  'Remote work has fundamentally transformed the way modern organizations operate and communicate.',
  'My cat sat on the windowsill all afternoon.',
  'It is crucial to note that collaboration tools play a pivotal role.',
];
const TEXT = SENTENCES.join(' ');
const span = (index) => {
  const start = TEXT.indexOf(SENTENCES[index]);
  return { start, end: start + SENTENCES[index].length, text: SENTENCES[index] };
};

function detectResult(overrides) {
  return Object.assign({
    score: 100,
    verdict: { basis: 'dominant_language', language: 'en', words: 207, label: 'likely_ai' },
    reason: null,
    supportedWords: 207,
    scoredWords: 207,
    languages: [{ language: 'en', sentenceLevel: true, supportedWords: 207, scoredWords: 207, score: 100, label: 'likely_ai' }],
    sentences: [
      Object.assign(span(0), { language: 'en', words: 12, score: 100, color: 'ai' }),
      Object.assign(span(1), { language: 'en', words: 8, score: 10, color: 'human' }),
      Object.assign(span(2), { language: 'en', words: 12, score: 60, color: 'suspicious' }),
    ],
    creditsCharged: 207,
    creditsRemaining: 4793,
  }, overrides);
}

function apiError(status, code, extra) {
  const body = Object.assign({ error: code, message: 'Server message for ' + code + '.' }, extra || {});
  const headers = typeof body.retryAfter === 'number' ? 'retry-after: ' + body.retryAfter + '\r\n' : '';
  return { status, responseText: JSON.stringify(body), responseHeaders: 'content-type: application/json\r\ncache-control: no-store\r\n' + headers };
}

function ok(body) {
  return { status: 200, responseText: JSON.stringify(body), responseHeaders: 'content-type: application/json\r\n' };
}

/** A GM_xmlhttpRequest stand-in built on fetch, with the same callback shape userscript managers use. */
function gmRequest(details) {
  fetch(details.url, {
    method: details.method,
    headers: details.headers,
    body: details.data,
    signal: AbortSignal.timeout(details.timeout),
  }).then(async (response) => {
    const headerLines = [];
    response.headers.forEach((value, name) => headerLines.push(name + ': ' + value));
    details.onload({ status: response.status, responseText: await response.text(), responseHeaders: headerLines.join('\r\n') });
  }, (error) => {
    if (error && error.name === 'TimeoutError') details.ontimeout();
    else details.onerror();
  });
}

/** Starts a local server that answers POST /api/v1/detect from a list of canned replies. */
async function fakeApi(replies) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
      const reply = replies.shift();
      if (!reply) {
        res.writeHead(500);
        res.end('no reply left');
        return;
      }
      if (reply.hang) return; // never answers, to exercise the timeout path
      const headers = {};
      reply.responseHeaders.split('\r\n').filter(Boolean).forEach((line) => {
        const at = line.indexOf(':');
        headers[line.slice(0, at)] = line.slice(at + 1).trim();
      });
      res.writeHead(reply.status, headers);
      res.end(reply.responseText);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: 'http://127.0.0.1:' + port,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

module.exports = { TEXT, SENTENCES, detectResult, apiError, ok, gmRequest, fakeApi };
