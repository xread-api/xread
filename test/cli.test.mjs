// Tests for the xread CLI: pure helpers, every command against a local mock API, TTY and piped
// output, config permissions, error codes, SSE streaming, skill install, self-update and install.sh.
// Run: npm test   (node --test, no dependencies)

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  run,
  VERSION,
  EXIT,
  SKILL_MD,
  parseArgs,
  parseTweetId,
  parseHandle,
  looksLikeXQuery,
  appendOperators,
  filterOperators,
  formatCount,
  formatAge,
  maskKey,
  compareVersions,
  createSseParser,
  stripAnsi,
  configPath,
  skillTargets,
  tweetMarkdown,
  tweetView,
  articleView,
  articleMarkdown,
  sha256Hex,
} from '../bin/xread.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'xread.mjs');
const GOOD_KEY = 'px_live_goodkey_0123456789abcdef';
const ANSI = /\x1b\[/;

// =====================================================================
// Mock API
// =====================================================================

const tweet = (i, extra = {}) => ({
  id: String(1900000000000000000n + BigInt(i)),
  url: `https://x.com/dev${i}/status/${1900000000000000000n + BigInt(i)}`,
  text: `Benchmark post number ${i}`,
  createdAt: new Date(Date.now() - 3 * 3600 * 1000).toUTCString(),
  likeCount: 1200 + i,
  retweetCount: 30,
  replyCount: 4,
  viewCount: 50000,
  author: { id: String(i), userName: `dev${i}`, name: `Dev ${i}`, followers: 15000, isBlueVerified: false },
  ...extra,
});
const compactTweet = (i) => ({
  id: String(1900000000000000000n + BigInt(i)),
  author: `dev${i}`,
  followers: 15000,
  text: `Ranked post ${i}`,
  age: '3h',
  likes: 1200,
  rts: 30,
  replies: 4,
  url: `https://x.com/dev${i}/status/${1900000000000000000n + BigInt(i)}`,
  signal_score: 80 - i,
  noise_flags: [],
});

// A long-form X Article the way the API returns it: `markdown` opens with the title and the cover,
// and the post that carries it repeats the whole article in `text`.
const LONG_BODY = Array.from({ length: 17000 }, (_v, i) => `word${i}`).join(' ');
const ARTICLE = {
  id: '500',
  title: 'How We Built The Lunar Map',
  preview_text: 'A long read about mapping the Moon.',
  markdown: `# How We Built The Lunar Map\n\n![](https://pbs.twimg.com/media/cover.jpg)\n\n## Part one\n\n${LONG_BODY}\n\nThe very last sentence of the article.`,
  plain_text: `Part one ${LONG_BODY} The very last sentence of the article.`,
  cover_media_url: 'https://pbs.twimg.com/media/cover.jpg',
  word_count: 17009,
};
const articleTweet = (i, article = ARTICLE, extra = {}) => tweet(i, { text: article.markdown, article, bookmarkCount: 912, ...extra });
const FREE_FOOTER = (left) => `---\n_xread.dev free tier (${left}/10 requests left this hour) · Need search, timelines, watchers & higher limits? curl -fsSL https://xread.dev/install.sh | sh_`;

class MockApi {
  constructor() {
    this.requests = [];
    this.tryCalls = 0;
    this.overrides = new Map();
    this.streamConnections = 0;
    this.cli = { version: VERSION, body: Buffer.from('#!/usr/bin/env node\nconsole.log("new")\n'), sha: null };
  }

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${this.server.address().port}`;
  }

  stop() {
    return new Promise((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(resolve);
    });
  }

  reset() {
    this.requests = [];
    this.overrides.clear();
    this.streamConnections = 0;
    this.tryCalls = 0;
  }

  // Free keyless reads: GET /try/<tweet|thread|article>/<id>, never authenticated.
  tryRoute(res, r) {
    const [, , kind, id] = r.path.split('/');
    this.tryCalls += 1;
    const remaining = 10 - this.tryCalls;
    const resetAt = Math.floor(Date.now() / 1000) + 1800;
    const rate = { 'X-RateLimit-Limit': '10', 'X-RateLimit-Remaining': String(remaining), 'X-RateLimit-Reset': String(resetAt), Vary: 'Accept' };
    const freeTier = { limit: 10, remaining, reset_at: resetAt };
    const post = kind === 'article' ? articleTweet(1) : tweet(1);
    if (r.query.format === 'json' || /application\/json/.test(r.headers.accept || '')) {
      const body = { tweet: post };
      if (kind === 'thread') body.thread = [post, tweet(2)];
      if (kind === 'article') Object.assign(body, { article: post.article, kind: 'article' });
      return this.send(res, 200, { ...body, free_tier: freeTier }, rate);
    }
    const markdown = kind === 'article' ? `@dev1 · Dev 1\n\n${ARTICLE.markdown}` : `@dev1 · Dev 1\n\nFree ${kind} ${id}`;
    return this.send(res, 200, `${markdown}\n\n${FREE_FOOTER(remaining)}\n`, { 'Content-Type': 'text/markdown; charset=utf-8', ...rate });
  }

  last(pathname) {
    const found = this.requests.filter((r) => r.path === pathname);
    return found[found.length - 1];
  }

  send(res, status, payload, headers = {}) {
    const body = typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': typeof payload === 'string' || Buffer.isBuffer(payload) ? 'text/plain' : 'application/json', ...headers });
    res.end(body);
  }

  handle(req, res) {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = new URL(req.url, this.url);
      const record = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      this.requests.push(record);
      const override = this.overrides.get(`${req.method} ${url.pathname}`);
      if (override) return override(req, res, record);
      return this.route(req, res, record);
    });
  }

  route(req, res, r) {
    const key = r.headers['x-api-key'];
    const credits = { 'X-Credits-Charged': '3', 'X-Credits-Remaining': '997' };
    if (r.path === '/health') return this.send(res, 200, { status: 'ok' });
    if (r.path === '/cli/version') return this.send(res, 200, { name: 'xread-cli', version: this.cli.version, sha256: this.cli.sha ?? crypto.createHash('sha256').update(this.cli.body).digest('hex') });
    if (r.path === '/cli/xread.mjs') return this.send(res, 200, this.cli.body);
    if (r.path === '/cli/xread.mjs.sha256') return this.send(res, 200, `${this.cli.sha ?? crypto.createHash('sha256').update(this.cli.body).digest('hex')}  xread.mjs\n`);
    if (r.path === '/api/v1/agent/compile-query') {
      return this.send(res, 200, { intent: r.body.intent, compiled_query: `${r.body.intent} -filter:nativeretweets`, explanation: 'Compiled.', suggested_query_type: 'Top', estimated_noise_reduction: '~40%', warnings: [] });
    }
    if (r.path.startsWith('/try/')) return this.tryRoute(res, r);
    if (key !== GOOD_KEY) return this.send(res, 401, { detail: 'Authentication required: send X-API-Key' }, { 'WWW-Authenticate': 'Bearer' });
    switch (`${r.method} ${r.path}`) {
      case 'GET /api/v1/agent/budget':
        return this.send(res, 200, { key_prefix: 'px_live_goo...', key_name: 'Starter', balance_credits: 997, unlimited: false, plan: 'pro', rate_limit_rpm: 120, credits_used: 3, total_requests: 1, credits_charged: 0 });
      case 'POST /api/v1/agent/search': {
        const fmt = r.body.format;
        const tweets = [compactTweet(1), compactTweet(2)];
        return this.send(res, 200, {
          status: 'success',
          format: fmt,
          query_type: r.body.queryType || 'Latest',
          compiled_query: r.body.query || r.body.intent,
          content: fmt === 'markdown' || fmt === 'toon' ? `## X search (${fmt})\n@dev1: Ranked post 1` : '',
          tweets: r.body.include_tweets || fmt === 'compact' || fmt === 'json' ? tweets : [],
          has_next_page: true,
          next_cursor: 'CUR2',
          stats: { returned_count: 2, filtered_noise_count: 1, output_estimated_tokens: 120, tokens_saved_pct: 70 },
          meta: { credits_charged: 2 },
        }, credits);
      }
      case 'POST /api/v1/agent/research':
        return this.send(res, 200, { status: 'success', format: r.body.format, topic: r.body.topic, compiled_query: 'q', summary_markdown: '# Research brief\n- [1] @dev1 point', citations: [{ n: 1 }], top_authors: [], key_signals: [], tweets: [], stats: { threads_expanded: 1, output_estimated_tokens: 50 } }, credits);
      case 'GET /twitter/tweet/advanced_search':
        return this.send(res, 200, { tweets: [tweet(1), tweet(2)], has_next_page: true, next_cursor: 'RAWCUR' }, credits);
      case 'GET /twitter/tweets':
        return this.send(res, 200, { tweets: r.query.tweet_ids.split(',').map((_id, i) => tweet(i + 1)) }, credits);
      case 'GET /twitter/tweet/replies':
        return this.send(res, 200, { tweets: [tweet(7)], has_next_page: false, next_cursor: '' }, credits);
      case 'GET /twitter/user/info':
        return this.send(res, 200, { data: { userName: r.query.userName, name: 'NASA', followers: 90000000, following: 200, statusesCount: 70000, description: 'Space agency', url: `https://x.com/${r.query.userName}` } }, credits);
      case 'GET /twitter/user/last_tweets':
        return this.send(res, 200, { data: { tweets: [tweet(3)] }, tweets: [tweet(3)], has_next_page: false, next_cursor: '' }, credits);
      case 'GET /twitter/user/followers':
      case 'GET /twitter/user/followings':
        return this.send(res, 200, { users: [{ userName: 'fan1', name: 'Fan', followers: 10, description: 'Builder' }], has_next_page: true, next_cursor: 'FCUR' }, credits);
      case 'POST /api/v1/web/search':
        return this.send(res, 200, { status: 'success', content: '1. **Example** example.com', results: [{ n: 1, title: 'Example', url: 'https://example.com/a', site: 'example.com', snippet: 'Snippet' }], stats: {} }, { 'X-Credits-Charged': '10' });
      case 'POST /api/v1/web/scrape':
        return this.send(res, 200, { status: 'success', url: r.body.url, title: 'Example page', content: '# Example page\nBody text', stats: { output_estimated_tokens: 9 } }, { 'X-Credits-Charged': '10' });
      case 'GET /api/v1/watchers':
        return this.send(res, 200, { watchers: [{ id: 'wch_1', name: 'agents', query: 'ai agents', interval_sec: 300, min_signal: 40, active: true, total_matches: 2, last_polled_at: null }], count: 1, limits: { max_watchers: 3 } });
      case 'POST /api/v1/watchers':
        return this.send(res, 201, { watcher: { id: 'wch_new', name: r.body.name, query: r.body.query, interval_sec: r.body.interval_sec || 300, min_signal: r.body.min_signal || 0 } });
      case 'POST /api/v1/watchers/wch_1/poll':
        return this.send(res, 200, { status: 'success', format: r.query.format, new_matches: 1, matches: [{ id: 5, signal_score: 77, tweet: tweet(4) }], content: r.query.format === 'markdown' ? '# Watcher: agents\n1 new match' : undefined });
      case 'PATCH /api/v1/watchers/wch_1':
        return this.send(res, 200, { watcher: { id: 'wch_1', active: r.body.active } });
      case 'DELETE /api/v1/watchers/wch_1':
        return this.send(res, 200, { ok: true, deleted: 'wch_1' });
      case 'GET /api/v1/watchers/wch_1/stream':
        return this.stream(res, r);
      default:
        if (r.path.startsWith('/api/v1/agent/articles/')) {
          const second = { id: '501', title: 'Field Notes', preview_text: 'Short notes from the field.', markdown: '# Field Notes\n\nShort body.', plain_text: 'Short body.', cover_media_url: '', word_count: 2 };
          return this.send(res, 200, { status: 'success', format: r.query.format, articles: [articleTweet(1), articleTweet(2, second, { bookmarkCount: 0 })], billable_tweets: 2, has_next_page: true, next_cursor: 'ACUR' }, { 'X-Credits-Charged': '2', 'X-Credits-Remaining': '995' });
        }
        if (r.path.startsWith('/api/v1/agent/thread/')) {
          return this.send(res, 200, { status: 'success', format: r.query.format, tweet_id: r.path.split('/').pop(), content: '# Thread\n1/ first\n2/ second', stats: { thread_length: 2, replies_returned: 1 } }, credits);
        }
        return this.send(res, 404, { detail: 'Not Found' });
    }
  }

  // First connection: connected + one match, then the connection drops without a closed frame.
  // Second connection must carry Last-Event-ID: 41 and receives the next match.
  stream(res, r) {
    this.streamConnections += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = (event, data, id) => `${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    if (this.streamConnections === 1) {
      res.write('retry: 250\n');
      res.write(frame('connected', { watcher_id: 'wch_1', name: 'agents', query: 'ai agents', last_event_id: 40 }));
      res.write(': keep-alive comment\n\n');
      res.write(frame('heartbeat', { watcher_id: 'wch_1' }));
      // split one frame across two writes to exercise the parser
      const match = frame('match', { id: 41, signal_score: 81, tweet: tweet(8) }, 41);
      res.write(match.slice(0, 20));
      setTimeout(() => {
        res.write(match.slice(20));
        res.end();
      }, 20);
      return;
    }
    res.write(frame('connected', { watcher_id: 'wch_1', name: 'agents', query: 'ai agents', last_event_id: Number(r.headers['last-event-id'] || 0) }));
    res.write(frame('match', { id: 42, signal_score: 90, tweet: tweet(9) }, 42));
    setTimeout(() => res.end(), 50);
  }
}

// =====================================================================
// Harness
// =====================================================================

const mock = new MockApi();
let tmpRoot;

function sandbox() {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'case-'));
  fs.mkdirSync(path.join(dir, 'home'));
  return dir;
}

function makeIO({ tty = false, env = {}, stdin, dir = sandbox(), signal, selfPath } = {}) {
  const stream = (isTTY) => ({ data: '', isTTY, columns: 100, write(chunk) { this.data += chunk; return true; } });
  return {
    stdout: stream(tty),
    stderr: stream(tty),
    stdin,
    env: { HOME: path.join(dir, 'home'), XDG_CONFIG_HOME: path.join(dir, 'config'), XREAD_BASE_URL: mock.url, ...env },
    cwd: dir,
    home: path.join(dir, 'home'),
    signal,
    selfPath,
    dir,
  };
}

async function xread(argv, options = {}) {
  const io = makeIO({ ...options, env: { XREAD_API_KEY: GOOD_KEY, ...(options.env || {}) } });
  const code = await run(argv, io);
  return { code, out: io.stdout.data, err: io.stderr.data, io };
}

async function xreadNoKey(argv, options = {}) {
  const io = makeIO(options);
  const code = await run(argv, io);
  return { code, out: io.stdout.data, err: io.stderr.data, io };
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xread-test-'));
  await mock.start();
});
after(async () => {
  await mock.stop();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => mock.reset());

// =====================================================================
// Pure helpers
// =====================================================================

describe('input parsing', () => {
  test('tweet IDs from numbers and every common status URL', () => {
    const id = '1234567890123456789';
    for (const input of [
      id,
      ` ${id} `,
      `https://x.com/user/status/${id}`,
      `https://twitter.com/user/status/${id}?s=20&t=abc`,
      `x.com/user/status/${id}/photo/1`,
      `https://mobile.twitter.com/user/status/${id}`,
      `https://x.com/i/web/status/${id}`,
      `https://www.x.com/user/statuses/${id}#m`,
      `https://fxtwitter.com/user/status/${id}`,
    ]) {
      assert.equal(parseTweetId(input), id, input);
    }
    for (const bad of ['', 'abc', 'https://x.com/user', 'https://example.com/status/123', '12345678901234567890123456']) {
      assert.throws(() => parseTweetId(bad), (error) => error.code === EXIT.USAGE, bad);
    }
  });

  test('handles strip @ and accept profile URLs', () => {
    assert.equal(parseHandle('@nasa'), 'nasa');
    assert.equal(parseHandle('nasa'), 'nasa');
    assert.equal(parseHandle('https://x.com/NASA'), 'NASA');
    assert.equal(parseHandle('twitter.com/elon_musk/'), 'elon_musk');
    assert.throws(() => parseHandle('not a handle'), (error) => error.code === EXIT.USAGE);
  });

  test('X query detection and filter operators', () => {
    assert.equal(looksLikeXQuery('from:nasa artemis'), true);
    assert.equal(looksLikeXQuery('"exact phrase" here'), true);
    assert.equal(looksLikeXQuery('llama OR mistral'), true);
    assert.equal(looksLikeXQuery('ai -crypto'), true);
    assert.equal(looksLikeXQuery('what people say about open weights models'), false);
    assert.equal(looksLikeXQuery('state-of-the-art agents'), false);
    const ops = filterOperators({ lang: 'en', 'no-retweets': true, media: true, 'min-likes': 100 });
    assert.deepEqual(ops, ['lang:en', '-filter:nativeretweets', 'filter:media', 'min_faves:100']);
    assert.equal(appendOperators('ai lang:ru', ops), 'ai lang:ru -filter:nativeretweets filter:media min_faves:100');
  });

  test('argument parser', () => {
    const spec = { limit: { type: 'number', alias: ['n'] }, 'no-retweets': { type: 'boolean' }, top: { type: 'boolean' } };
    const parsed = parseArgs(['hello', '-n', '5', '--top', '--no-retweets', '--out=a.md', '--no-color', '--', '--literal'], spec);
    assert.deepEqual(parsed._, ['hello', '--literal']);
    assert.equal(parsed.flags.limit, 5);
    assert.equal(parsed.flags.top, true);
    assert.equal(parsed.flags['no-retweets'], true);
    assert.equal(parsed.flags.out, 'a.md');
    assert.equal(parsed.flags.color, false);
    assert.equal(parseArgs(['--limit=7'], spec).flags.limit, 7);
    assert.throws(() => parseArgs(['--nope'], spec), /Unknown option: --nope/);
    assert.throws(() => parseArgs(['--limit'], spec), /needs a value/);
    assert.throws(() => parseArgs(['--limit', 'ten'], spec), /needs a number/);
    assert.throws(() => parseArgs(['--top=maybe'], spec), /takes no value/);
  });

  test('formatting helpers', () => {
    assert.equal(formatCount(999), '999');
    assert.equal(formatCount(1234), '1.2K');
    assert.equal(formatCount(15000), '15K');
    assert.equal(formatCount(2_500_000), '2.5M');
    assert.equal(formatAge(Date.now() - 90 * 1000), '1m');
    assert.equal(formatAge(Date.now() - 5 * 3600 * 1000), '5h');
    assert.equal(maskKey('px_live_abcdefghijklmnop'), 'px_live_ab…op');
    assert.equal(compareVersions('0.2.0', '0.1.9'), 1);
    assert.equal(compareVersions('v1.0.0', '1.0.0'), 0);
    assert.equal(compareVersions('1.0.0', '1.0.1'), -1);
    assert.match(tweetMarkdown(tweet(1)), /^### @dev1 \(Dev 1\) · 3h\nBenchmark post number 1\n.*likes.*\nhttps:\/\/x\.com\/dev1\/status\//);
  });

  test('config path respects XDG_CONFIG_HOME', () => {
    assert.equal(configPath({ XDG_CONFIG_HOME: '/tmp/cfg' }, '/home/u'), '/tmp/cfg/xread/config.json');
    assert.equal(configPath({}, '/home/u'), '/home/u/.config/xread/config.json');
    assert.equal(configPath({ XDG_CONFIG_HOME: 'relative' }, '/home/u'), '/home/u/.config/xread/config.json');
  });

  test('SSE parser handles split chunks, CRLF, comments, retry and multi-line data', () => {
    const parser = createSseParser();
    assert.deepEqual(parser.feed('retry: 500\nid: 7\nevent: ma'), []);
    const events = parser.feed('tch\r\ndata: {"a":1}\r\n\r\n: comment\n\ndata: line1\ndata: line2\n\n');
    assert.deepEqual(events, [
      { id: '7', event: 'match', data: '{"a":1}', retry: 500 },
      { id: undefined, event: 'message', data: 'line1\nline2', retry: undefined },
    ]);
  });
});

// =====================================================================
// Help, version, dispatch
// =====================================================================

describe('help and version', () => {
  test('--version and -v', async () => {
    for (const flag of ['--version', '-v']) {
      const { code, out } = await xreadNoKey([flag]);
      assert.equal(code, 0);
      assert.equal(out, `xread ${VERSION}\n`);
    }
  });

  test('top-level help lists every command', async () => {
    for (const argv of [['--help'], ['-h'], ['help'], []]) {
      const { code, out } = await xreadNoKey(argv);
      assert.equal(code, 0, argv.join(' '));
      for (const name of ['auth', 'status', 'balance', 'search', 'compile', 'research', 'thread', 'tweet', 'article <url|id>', 'articles <handle>', 'replies', 'user', 'tweets', 'followers', 'following', 'web search', 'web read', 'watch', 'skill install', 'update']) {
        assert.ok(out.includes(name), `${name} missing from help`);
      }
    }
  });

  test('every subcommand has its own help', async () => {
    for (const command of ['auth', 'status', 'balance', 'search', 's', 'compile', 'research', 'thread', 'tweet', 'article', 'articles', 'replies', 'user', 'tweets', 'timeline', 'followers', 'following', 'web', 'read', 'watch', 'skill', 'update']) {
      const { code, out } = await xreadNoKey([command, '--help']);
      assert.equal(code, 0, command);
      assert.match(out, /^Usage: xread /, command);
      assert.equal(mock.requests.length, 0, `${command} --help must not call the API`);
    }
    assert.match((await xreadNoKey(['help', 'search'])).out, /--min-signal/);
    assert.match((await xreadNoKey(['web', 'search', '-h'])).out, /--tbs/);
  });

  test('unknown commands suggest the closest one', async () => {
    const { code, err } = await xreadNoKey(['serch', 'x']);
    assert.equal(code, EXIT.USAGE);
    assert.match(err, /Unknown command: serch\. Did you mean: xread search\?/);
  });

  test('global options before the command are not mistaken for it', async () => {
    const { code, out } = await xreadNoKey(['--api-key', GOOD_KEY, '--base-url', mock.url, 'balance']);
    assert.equal(code, 0);
    assert.equal(out.trim(), '997');
  });
});

// =====================================================================
// Auth, config and status
// =====================================================================

describe('auth and status', () => {
  test('auth saves the key with 0600 after a free verification', async () => {
    const { code, err, io } = await xreadNoKey(['auth', GOOD_KEY]);
    assert.equal(code, 0, err);
    const file = path.join(io.env.XDG_CONFIG_HOME, 'xread', 'config.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { api_key: GOOD_KEY, key_origin: mock.url });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
    assert.match(err, /Saved px_live_go…ef .*\(mode 0600\)/);
    assert.match(err, /Verified: 997 credits · pro plan · 120 req\/min/);
    assert.equal(mock.last('/api/v1/agent/budget').headers['x-api-key'], GOOD_KEY);
    assert.ok(!err.includes(GOOD_KEY), 'the full key is never printed');
  });

  test('auth rejects a bad key and saves nothing', async () => {
    const { code, err, io } = await xreadNoKey(['auth', 'px_live_wrong_key_123456']);
    assert.equal(code, EXIT.AUTH);
    assert.match(err, /Authentication required\. Run: xread auth {2}\(or set XREAD_API_KEY\)\. Get a key at http:\/\/127\.0\.0\.1:\d+\/app\/keys/);
    assert.equal(fs.existsSync(path.join(io.env.XDG_CONFIG_HOME, 'xread', 'config.json')), false);
  });

  test('auth --no-verify, --base-url and a key piped on stdin', async () => {
    const piped = await xreadNoKey(['auth', '--no-verify', '--base-url', 'https://staging.example.test'], { stdin: Readable.from([`${GOOD_KEY}\n`]) });
    assert.equal(piped.code, 0, piped.err);
    const saved = JSON.parse(fs.readFileSync(path.join(piped.io.env.XDG_CONFIG_HOME, 'xread', 'config.json'), 'utf8'));
    assert.deepEqual(saved, { api_key: GOOD_KEY, base_url: 'https://staging.example.test' });
    assert.equal(mock.requests.length, 0);
  });

  test('auth logout removes the saved key', async () => {
    const dir = sandbox();
    await run(['auth', GOOD_KEY], makeIO({ dir }));
    const io = makeIO({ dir });
    assert.equal(await run(['auth', 'logout'], io), 0);
    assert.match(io.stderr.data, /Removed the saved API key/);
    assert.equal(fs.existsSync(path.join(io.env.XDG_CONFIG_HOME, 'xread', 'config.json')), false);
    const after = makeIO({ dir });
    assert.equal(await run(['status'], after), EXIT.AUTH);
  });

  test('reports hide the home directory', async () => {
    const status = await xread(['status', '--json'], { env: { XDG_CONFIG_HOME: '' } });
    assert.equal(status.code, 0);
    assert.equal(JSON.parse(status.out).config_path, '~/.config/xread/config.json');
    assert.ok(!(status.out + status.err).includes(status.io.home));
  });

  test('key priority: --api-key, then XREAD_API_KEY, then config', async () => {
    const dir = sandbox();
    fs.mkdirSync(path.join(dir, 'config', 'xread'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config', 'xread', 'config.json'), JSON.stringify({ api_key: 'px_live_from_config_000000', base_url: mock.url }));
    await run(['balance'], makeIO({ dir }));
    assert.equal(mock.last('/api/v1/agent/budget').headers['x-api-key'], 'px_live_from_config_000000');
    await run(['balance'], makeIO({ dir, env: { XREAD_API_KEY: 'px_live_from_env_00000000' } }));
    assert.equal(mock.last('/api/v1/agent/budget').headers['x-api-key'], 'px_live_from_env_00000000');
    await run(['balance', '--api-key', GOOD_KEY], makeIO({ dir, env: { XREAD_API_KEY: 'px_live_from_env_00000000' } }));
    assert.equal(mock.last('/api/v1/agent/budget').headers['x-api-key'], GOOD_KEY);
  });

  test('base URL priority: --base-url, then XREAD_BASE_URL, then config, then default', async () => {
    const dir = sandbox();
    fs.mkdirSync(path.join(dir, 'config', 'xread'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config', 'xread', 'config.json'), JSON.stringify({ api_key: GOOD_KEY, base_url: mock.url }));
    const fromConfig = makeIO({ dir, env: { XREAD_BASE_URL: '' } });
    assert.equal(await run(['balance'], fromConfig), 0);
    const envWins = makeIO({ dir, env: { XREAD_BASE_URL: 'http://127.0.0.1:1' } });
    assert.equal(await run(['balance'], envWins), EXIT.AUTH, 'saved credentials are bound to the configured origin');
    const flagWins = makeIO({ dir, env: { XREAD_BASE_URL: 'http://127.0.0.1:1' } });
    assert.equal(await run(['balance', '--base-url', mock.url], flagWins), 0);
    const json = makeIO({ dir: sandbox(), env: { XREAD_BASE_URL: '' } });
    await run(['status', '--json', '--base-url', 'not a url'], json);
    assert.match(json.stderr.data, /Invalid base URL/);
  });

  test('status: piped text, --json, and exit 3 without a key', async () => {
    const piped = await xread(['status']);
    assert.equal(piped.code, 0);
    assert.doesNotMatch(piped.out, ANSI);
    assert.match(piped.out, /Server: +http:\/\/127\.0\.0\.1:\d+ \(ok\)/);
    assert.match(piped.out, /Key: +px_live_go…ef from env XREAD_API_KEY/);
    assert.match(piped.out, /Plan: +pro\nCredits: +997\nRate: +120 requests\/min/);
    assert.ok(!piped.out.includes(GOOD_KEY));

    const asJson = await xread(['auth', 'status', '--json']);
    const report = JSON.parse(asJson.out);
    assert.equal(report.health, 'ok');
    assert.equal(report.budget.balance_credits, 997);
    assert.equal(report.key_source, 'env XREAD_API_KEY');

    const missing = await xreadNoKey(['status']);
    assert.equal(missing.code, EXIT.AUTH);
    assert.match(missing.out, /Key: +not configured/);
    assert.match(missing.err, /Authentication required\. Run: xread auth/);
  });

  test('balance prints only the number when piped, a card on a TTY', async () => {
    assert.equal((await xread(['balance'])).out, '997\n');
    const tty = await xread(['balance'], { tty: true });
    assert.match(tty.out, ANSI);
    assert.match(stripAnsi(tty.out), /Credits +997/);
  });
});

// =====================================================================
// X search, compile, research
// =====================================================================

describe('search', () => {
  test('all renderers exclude internal JSON fields and stderr omits server diagnostics', async () => {
    const marker = 'private-fixture-marker';
    const route = 'POST /api/v1/agent/search';
    mock.overrides.set(route, (_req, res) => mock.send(res, 200, {
      meta: { account_handle: marker, proxy_country: marker, cached: true },
      tweets: [{ text: 'visible', author: { cookie: marker }, worker_id: marker }],
      content: 'visible',
    }));
    for (const mode of ['--json', '--compact', '--md', '--toon']) {
      const result = await xread(['search', 'sample', mode]);
      assert.equal(result.code, 0);
      assert.match(result.out, /visible/);
      assert.ok(!(result.out + result.err).includes(marker));
    }
    for (const body of [marker, { detail: marker }, { detail: [{ msg: marker, loc: ['body', marker] }] }]) {
      mock.overrides.set(route, (_req, res) => mock.send(res, 502, body));
      const failure = await xread(['search', 'sample']);
      assert.equal(failure.code, EXIT.NETWORK);
      assert.ok(!(failure.err + failure.out).includes(marker));
    }
    const invalid = await xread(['search', 'sample', '--base-url', 'https://example.org/?key=' + marker]);
    assert.equal(invalid.code, EXIT.USAGE);
    assert.ok(!invalid.err.includes(marker));
  });

  test('plain language goes out as an intent with mapped flags; piped output is Markdown', async () => {
    const { code, out, err } = await xread(['search', 'open weights benchmarks', '-n', '7', '--budget', '1500', '--min-signal', '30', '--top']);
    assert.equal(code, 0, err);
    const body = mock.last('/api/v1/agent/search').body;
    assert.deepEqual(
      { intent: body.intent, count: body.count, max_tokens: body.max_tokens, min_signal: body.min_signal, queryType: body.queryType, format: body.format, include_tweets: body.include_tweets },
      { intent: 'open weights benchmarks', count: 7, max_tokens: 1500, min_signal: 30, queryType: 'Top', format: 'markdown', include_tweets: false },
    );
    assert.equal(out, "## X search (markdown)\n@dev1: Ranked post 1\n\nNext page: xread search 'open weights benchmarks' --cursor CUR2\n");
    assert.equal(err, '', 'nothing on stderr when piped');
  });

  test('X operators are sent as a query; filter flags are appended', async () => {
    await xread(['s', 'from:nasa artemis', '--lang', 'en', '--no-retweets', '--media', '--min-likes', '50', '--latest', '--cursor', 'C1']);
    const body = mock.last('/api/v1/agent/search').body;
    assert.equal(body.query, 'from:nasa artemis lang:en -filter:nativeretweets filter:media min_faves:50');
    assert.equal(body.intent, undefined);
    assert.equal(body.queryType, 'Latest');
    assert.equal(body.cursor, 'C1');
  });

  test('plain language with filter flags is compiled first (free) and then searched', async () => {
    await xread(['search', 'agent payments', '--lang', 'ru', '--no-retweets']);
    assert.deepEqual(mock.last('/api/v1/agent/compile-query').body, { intent: 'agent payments', lang: 'ru', exclude_retweets: true });
    assert.equal(mock.last('/api/v1/agent/search').body.query, 'agent payments -filter:nativeretweets');
  });

  test('--toon, --compact and --json', async () => {
    const toon = await xread(['search', 'x', '--toon']);
    assert.equal(mock.last('/api/v1/agent/search').body.format, 'toon');
    assert.match(toon.out, /## X search \(toon\)/);

    const compact = await xread(['search', 'x', '--compact']);
    const lines = compact.out.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].author, 'dev1');
    assert.match(compact.err, /Next page/);

    const asJson = await xread(['search', 'x', '--json']);
    assert.equal(JSON.parse(asJson.out).next_cursor, 'CUR2');
    assert.equal(mock.last('/api/v1/agent/search').body.format, 'json');

    const twoFormats = await xread(['search', 'x', '--json', '--md']);
    assert.equal(twoFormats.code, EXIT.USAGE);
  });

  test('TTY output: colored cards on stdout, credit footer on stderr, NO_COLOR respected', async () => {
    const tty = await xread(['search', 'open weights'], { tty: true });
    assert.equal(tty.code, 0);
    assert.match(tty.out, ANSI);
    const plain = stripAnsi(tty.out);
    assert.match(plain, / 1 {2}@dev1 · 3h · signal 79\n {4}Ranked post 1\n {4}1\.2K likes · 30 reposts · 4 replies\n {4}https:\/\/x\.com\/dev1\/status\//);
    assert.match(stripAnsi(tty.err), /2 tweets · 1 noise filtered · ~120 tokens \(70% saved\) · 3 credits · 997 left/);
    assert.equal(mock.last('/api/v1/agent/search').body.include_tweets, true);

    const noColor = await xread(['search', 'open weights'], { tty: true, env: { NO_COLOR: '1' } });
    assert.doesNotMatch(noColor.out, ANSI);
    assert.doesNotMatch(noColor.err, ANSI);
    assert.match(noColor.out, /@dev1/);
    const flag = await xread(['search', 'open weights', '--no-color'], { tty: true });
    assert.doesNotMatch(flag.out, ANSI);
    const quiet = await xread(['search', 'open weights', '-q'], { tty: true });
    assert.equal(stripAnsi(quiet.err), '');
  });

  test('--raw uses the twitterapi.io-compatible search with cursor', async () => {
    const { out } = await xread(['search', 'ai agents', '--raw', '--cursor', 'RC', '-n', '5', '--top']);
    const req = mock.last('/twitter/tweet/advanced_search');
    assert.deepEqual(req.query, { query: 'ai agents', queryType: 'Top', cursor: 'RC', count: '5' });
    assert.match(out, /^# X search: ai agents\n\n### @dev1 \(Dev 1\)/);
    assert.match(out, /Next page: xread search 'ai agents' --raw --cursor RAWCUR\n$/);
  });

  test('-o writes clean output to a file and a summary to stderr', async () => {
    const { code, out, err, io } = await xread(['search', 'x', '-o', 'out/result.md'], { tty: true });
    assert.equal(code, 0);
    assert.equal(out, '');
    const file = path.join(io.dir, 'out', 'result.md');
    const saved = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(saved, ANSI);
    assert.match(saved, /## X search \(markdown\)/, 'a file gets the piped format, not cards');
    assert.match(err, new RegExp(`Saved \\d+ bytes to ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(3 credits, 997 left\\)`));
  });

  test('usage errors', async () => {
    assert.equal((await xread(['search'])).code, EXIT.USAGE);
    assert.equal((await xread(['search', 'x', '-n', '99'])).code, EXIT.USAGE);
    assert.equal((await xread(['search', 'x', '--top', '--latest'])).code, EXIT.USAGE);
    assert.equal(mock.requests.length, 0);
  });
});

describe('compile and research', () => {
  test('compile prints only the query when piped and works without a key', async () => {
    const piped = await xreadNoKey(['compile', 'viral posts about mcp', '--lang', 'en', '--media']);
    assert.equal(piped.code, 0);
    assert.equal(piped.out, 'viral posts about mcp -filter:nativeretweets\n');
    const req = mock.last('/api/v1/agent/compile-query');
    assert.deepEqual(req.body, { intent: 'viral posts about mcp', lang: 'en', require_media: true });
    assert.equal(req.headers['x-api-key'], undefined);
    const withKey = await xread(['compile', 'x', '--json']);
    assert.equal(JSON.parse(withKey.out).suggested_query_type, 'Top');
    assert.equal(mock.last('/api/v1/agent/compile-query').headers['x-api-key'], GOOD_KEY);
    const tty = await xread(['compile', 'x'], { tty: true });
    assert.match(stripAnsi(tty.out), /0 credits/);
  });

  test('research maps --web, --budget, -n and prints the brief', async () => {
    const { code, out } = await xread(['research', 'agent payment protocols', '--web', '--budget', '3000', '-n', '10', '--threads', '1']);
    assert.equal(code, 0);
    const body = mock.last('/api/v1/agent/research').body;
    assert.deepEqual(
      { topic: body.topic, include_web: body.include_web, max_tokens: body.max_tokens, max_tweets: body.max_tweets, max_threads: body.max_threads, format: body.format },
      { topic: 'agent payment protocols', include_web: true, max_tokens: 3000, max_tweets: 10, max_threads: 1, format: 'markdown' },
    );
    assert.equal(out, '# Research brief\n- [1] @dev1 point\n');
  });

  test('research --toon falls back to compact with a note', async () => {
    const { code, out, err } = await xread(['research', 'x', '--toon']);
    assert.equal(code, 0);
    assert.equal(mock.last('/api/v1/agent/research').body.format, 'compact');
    assert.match(err, /no TOON format/);
    assert.equal(JSON.parse(out).topic, 'x');
  });
});

// =====================================================================
// Threads, tweets, users
// =====================================================================

describe('tweets and users', () => {
  test('thread accepts a status URL and maps --budget and -n', async () => {
    const { code, out } = await xread(['thread', 'https://x.com/someone/status/1234567890123456789?s=20', '--budget', '2000', '-n', '5']);
    assert.equal(code, 0);
    const req = mock.last('/api/v1/agent/thread/1234567890123456789');
    assert.deepEqual(req.query, { format: 'markdown', max_replies: '5', max_tokens: '2000' });
    assert.equal(out, '# Thread\n1/ first\n2/ second\n');
    await xread(['thread', '1234567890123456789', '--json']);
    assert.equal(mock.last('/api/v1/agent/thread/1234567890123456789').query.format, 'json');
  });

  test('tweet fetches several IDs and URLs in one call', async () => {
    const { out } = await xread(['tweet', 'https://twitter.com/a/status/111', '222', '111']);
    assert.equal(mock.last('/twitter/tweets').query.tweet_ids, '111,222');
    assert.equal((out.match(/^### @/gm) || []).length, 2);
  });

  test('replies, user --tweets, tweets --replies, followers and following', async () => {
    await xread(['replies', 'x.com/a/status/333', '--cursor', 'RC']);
    assert.deepEqual(mock.last('/twitter/tweet/replies').query, { tweetId: '333', cursor: 'RC' });

    const user = await xread(['user', '@NASA', '--tweets', '-n', '3']);
    assert.equal(mock.last('/twitter/user/info').query.userName, 'NASA');
    assert.equal(mock.last('/twitter/user/last_tweets').query.count, '3');
    assert.match(user.out, /^# NASA \(@NASA\)\n\nSpace agency\n\n- Followers: 90,000,000/);
    assert.match(user.out, /## Latest posts\n\n### @dev3/);

    await xread(['timeline', 'https://x.com/nasa', '--replies', '-n', '4']);
    assert.deepEqual(mock.last('/twitter/user/last_tweets').query, { userName: 'nasa', count: '4', includeReplies: 'true' });

    const followers = await xread(['followers', 'nasa', '-n', '2']);
    assert.deepEqual(mock.last('/twitter/user/followers').query, { userName: 'nasa', count: '2' });
    assert.match(followers.out, /^# Followers of @nasa\n\n- @fan1 \(Fan\) · 10 followers · Builder\n\nNext page: xread followers nasa --cursor FCUR\n$/);

    const following = await xread(['following', '@nasa', '--json']);
    assert.ok(mock.last('/twitter/user/followings'));
    assert.equal(JSON.parse(following.out).users[0].userName, 'fan1');
  });

  test('TTY cards for users and timelines', async () => {
    const tty = await xread(['user', 'nasa'], { tty: true });
    assert.match(stripAnsi(tty.out), /^NASA @nasa\n {2}Space agency\n {2}90M followers {2}200 following {2}70K posts/);
  });
});

// =====================================================================
// Free keyless reads (0.2.0): tweet, thread and article without an API key
// =====================================================================

describe('keyless free tier', () => {
  const hint = (left) => `free tier (${left}/10 left this hour) - run 'xread auth' for search, timelines & full limits (${mock.url})\n`;

  test('tweet, thread and article fall back to /try/* instead of failing with exit 3', async () => {
    const cases = [
      ['tweet', 'https://x.com/NASA/status/1234567890123456789'],
      ['thread', '1234567890123456789'],
      ['article', 'x.com/NASA/article/1234567890123456789'],
    ];
    for (const [i, [command, target]] of cases.entries()) {
      const { code, out, err } = await xreadNoKey([command, target]);
      assert.equal(code, EXIT.OK, `${command}: ${err}`);
      const req = mock.last(`/try/${command}/1234567890123456789`);
      assert.ok(req, `${command} must call /try/${command}/<id>`);
      assert.equal(req.headers['x-api-key'], undefined);
      assert.equal(req.headers.accept, 'text/markdown');
      assert.deepEqual(req.query, {});
      assert.equal(err, hint(9 - i));
      assert.ok(!out.includes('free tier'), 'the server footer is not repeated on stdout');
      assert.doesNotMatch(out + err, ANSI);
      if (command !== 'article') assert.equal(out, `@dev1 · Dev 1\n\nFree ${command} 1234567890123456789\n`);
    }
    assert.equal(mock.requests.length, 3, 'one request per command, nothing authenticated');
  });

  test('a keyless article arrives whole: 17,000 words, first to last sentence', async () => {
    const { code, out } = await xreadNoKey(['article', '1234567890123456789']);
    assert.equal(code, EXIT.OK);
    assert.ok(out.startsWith('@dev1 · Dev 1\n\n# How We Built The Lunar Map\n'));
    assert.ok(out.includes(LONG_BODY));
    assert.ok(out.endsWith('The very last sentence of the article.\n'));
  });

  test('--json and --compact ask for ?format=json and read the quota from free_tier', async () => {
    const full = await xreadNoKey(['thread', '111', '--json']);
    const req = mock.last('/try/thread/111');
    assert.equal(req.query.format, 'json');
    assert.equal(req.headers.accept, 'application/json');
    const data = JSON.parse(full.out);
    assert.equal(data.thread.length, 2);
    assert.deepEqual(Object.keys(data.free_tier), ['limit', 'remaining', 'reset_at']);
    assert.equal(full.err, hint(9));

    const compact = await xreadNoKey(['article', '111', '--compact']);
    assert.equal(compact.out.trim().split('\n').length, 1);
    assert.equal(JSON.parse(compact.out).article.word_count, 17009);
    assert.equal(compact.err, hint(8));

    // no rate-limit headers: the numbers come from the JSON body
    mock.overrides.set('GET /try/tweet/111', (_req, res) => mock.send(res, 200, { tweet: tweet(1), free_tier: { limit: 10, remaining: 4, reset_at: 0 } }));
    assert.equal((await xreadNoKey(['tweet', '111', '--json'])).err, hint(4));
  });

  test('-q silences the hint, -o writes the Markdown to a file, a TTY gets styled Markdown', async () => {
    const quiet = await xreadNoKey(['tweet', '111', '-q']);
    assert.equal(quiet.err, '');
    const saved = await xreadNoKey(['thread', '111', '-o', 'thread.md']);
    assert.equal(fs.readFileSync(path.join(saved.io.dir, 'thread.md'), 'utf8'), '@dev1 · Dev 1\n\nFree thread 111\n');
    assert.equal(saved.out, '');
    const tty = await xreadNoKey(['article', '111'], { tty: true });
    assert.match(tty.out, ANSI);
    assert.ok(stripAnsi(tty.out).includes('How We Built The Lunar Map'));
    assert.match(stripAnsi(tty.err), /^free tier \(\d\/10 left this hour\) - run 'xread auth'/);
  });

  test('429 without a key exits 5 with the seconds to wait and the way to unlock', async () => {
    mock.overrides.set('GET /try/thread/111', (_req, res) =>
      mock.send(res, 429, `Free IP quota reached (10 requests/hour). Next request in 12 minutes.\n\n${FREE_FOOTER(0)}\n`, { 'Retry-After': '703', 'X-RateLimit-Limit': '10', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 703) }));
    const limited = await xreadNoKey(['thread', '111']);
    assert.equal(limited.code, EXIT.RATE_LIMIT);
    assert.equal(limited.out, '');
    assert.equal(limited.err, `Error: Free tier limit reached (10 requests per hour without a key). Retry in 703s, or run 'xread auth' for search, timelines & full limits (${mock.url}). Get a key at ${mock.url}/app/keys\n`);

    // only X-RateLimit-Reset (epoch seconds), JSON body
    mock.overrides.set('GET /try/article/111', (_req, res) =>
      mock.send(res, 429, { error: 'Free IP quota reached (10 requests/hour).', free_tier: { limit: 10, remaining: 0, reset_at: 0 } }, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 120) }));
    const byReset = await xreadNoKey(['article', '111', '--json']);
    assert.equal(byReset.code, EXIT.RATE_LIMIT);
    assert.match(byReset.err, /Retry in 1[12]\ds, or run 'xread auth'/);

    // shared free capacity is busy while this IP still has requests left
    mock.overrides.set('GET /try/tweet/111', (_req, res) => mock.send(res, 429, 'Free reads are busy. Retry in 2s.', { 'Retry-After': '2', 'X-RateLimit-Remaining': '7' }));
    const busy = await xreadNoKey(['tweet', '111']);
    assert.equal(busy.code, EXIT.RATE_LIMIT);
    assert.match(busy.err, /The free tier is busy right now\. Retry in 2s, or run 'xread auth'/);
  });

  test('keyless errors keep their exit codes and drop the footer', async () => {
    mock.overrides.set('GET /try/tweet/111', (_req, res) => mock.send(res, 404, `Post not found.\n\n${FREE_FOOTER(8)}\n`));
    const missing = await xreadNoKey(['tweet', '111']);
    assert.equal(missing.code, EXIT.ERROR);
    assert.equal(missing.err, 'Error: Not found: Post not found.\n');

    mock.overrides.set('GET /try/thread/111', (_req, res) => mock.send(res, 503, { error: 'Post temporarily unavailable.', free_tier: { limit: 10, remaining: 7, reset_at: 0 } }));
    const down = await xreadNoKey(['thread', '111', '--json']);
    assert.equal(down.code, EXIT.NETWORK);
    assert.match(down.err, /Service temporarily unavailable \(HTTP 503\): Post temporarily unavailable\./);

    // a server without the free endpoints: the old behaviour, a clean auth prompt
    mock.overrides.set('GET /try/article/111', (_req, res) => mock.send(res, 404, { detail: 'Not Found' }));
    const old = await xreadNoKey(['article', '111']);
    assert.equal(old.code, EXIT.AUTH);
    assert.match(old.err, /^Error: Authentication required\. Run: xread auth/);
  });

  test('only single reads are free: several tweets, search and articles still ask for a key', async () => {
    const many = await xreadNoKey(['tweet', '111', '222']);
    assert.equal(many.code, EXIT.AUTH);
    assert.match(many.err, /Authentication required\. Run: xread auth[^\n]*\nWithout a key xread reads one post per call: xread tweet <url_or_id> \(10 free requests per hour\)/);

    const search = await xreadNoKey(['search', 'x']);
    assert.equal(search.code, EXIT.AUTH);
    assert.match(search.err, /\nNo key needed for one post, thread or X Article: xread tweet\|thread\|article <url_or_id> \(10 free requests per hour\)\n$/);

    const list = await xreadNoKey(['articles', 'nasa']);
    assert.equal(list.code, EXIT.AUTH);
    assert.match(list.err, /^Error: Authentication required\. Run: xread auth[^\n]*\nListing an account's X Articles needs a key\. One article is free without it: xread article <url_or_id>/);
    assert.equal(mock.requests.length, 0, 'no request is made');
  });

  test('with a key the full API is used and /try is never touched', async () => {
    mock.overrides.set('GET /twitter/tweets', (_req, res) => mock.send(res, 200, { tweets: [articleTweet(1)] }, { 'X-Credits-Charged': '1' }));
    for (const argv of [['tweet', '111'], ['thread', '111'], ['article', '111']]) {
      const { code, err } = await xread(argv);
      assert.equal(code, EXIT.OK, argv.join(' '));
      assert.ok(!err.includes('free tier'), 'no free-tier hint with a key');
    }
    assert.deepEqual(mock.requests.map((r) => r.path), ['/twitter/tweets', '/api/v1/agent/thread/111', '/twitter/tweets']);
    assert.ok(mock.requests.every((r) => r.headers['x-api-key'] === GOOD_KEY));
  });
});

// =====================================================================
// X Articles (0.2.0)
// =====================================================================

describe('X Articles', () => {
  const withArticle = (payload) => mock.overrides.set('GET /twitter/tweets', (_req, res) => mock.send(res, 200, payload, { 'X-Credits-Charged': '1', 'X-Credits-Remaining': '996' }));

  test('article prints title, author, metrics with views and bookmarks, word count and the whole body', async () => {
    withArticle({ tweets: [articleTweet(1)] });
    const { code, out, err } = await xread(['article', 'https://x.com/dev1/status/1900000000000000001']);
    assert.equal(code, EXIT.OK, err);
    assert.equal(mock.last('/twitter/tweets').query.tweet_ids, '1900000000000000001');
    const head = out.split('\n').slice(0, 7);
    assert.deepEqual(head, [
      '# How We Built The Lunar Map',
      '',
      'By @dev1 (Dev 1) · 3h · 17,009 words',
      '1.2K likes · 30 reposts · 4 replies · 50K views · 912 bookmarks',
      'https://x.com/dev1/status/1900000000000000001',
      '',
      '![](https://pbs.twimg.com/media/cover.jpg)',
    ]);
    assert.equal((out.match(/^# How We Built The Lunar Map$/gm) || []).length, 1, 'the title is printed once');
    assert.ok(!out.includes('Cover: '), 'the cover is not listed twice');
    assert.ok(out.includes(`## Part one\n\n${LONG_BODY}\n\nThe very last sentence of the article.\n`), 'the body is not truncated');
    assert.equal(out.split(LONG_BODY).length, 2, 'the body is printed once although the post text repeats it');
  });

  test('article: --json, --compact, -o, TTY, a quoted article and posts without one', async () => {
    withArticle({ tweets: [articleTweet(1)] });
    assert.equal(JSON.parse((await xread(['article', '111', '--json'])).out).tweets[0].article.word_count, 17009);
    assert.equal(JSON.parse((await xread(['article', '111', '--compact'])).out).article.title, ARTICLE.title);
    const saved = await xread(['article', '111', '-o', 'out/article.md']);
    assert.ok(fs.readFileSync(path.join(saved.io.dir, 'out', 'article.md'), 'utf8').endsWith('The very last sentence of the article.\n'));
    const tty = await xread(['article', '111'], { tty: true });
    assert.match(tty.out, ANSI);
    assert.match(stripAnsi(tty.err), /17,009 words · 1 credits · 996 left/);

    // the post only quotes an article: the quoted author and metrics head the document
    withArticle({ tweets: [tweet(5, { text: 'Worth a read', quoted_tweet: articleTweet(6) })] });
    const quoted = await xread(['article', '111']);
    assert.match(quoted.out, /^# How We Built The Lunar Map\n\nBy @dev6 \(Dev 6\) · 3h · 17,009 words\n/);

    // cover printed when the body does not embed it; preview-only articles say so
    withArticle({ tweets: [tweet(7, { article: { id: '9', title: 'Teaser', preview_text: 'Only a teaser.', markdown: '', plain_text: '', cover_media_url: 'https://pbs.twimg.com/media/c2.jpg', word_count: 0, is_preview: true } })] });
    const teaser = await xread(['article', '111']);
    assert.match(teaser.out, /^# Teaser\n\nBy @dev7 \(Dev 7\) · 3h · preview only\n[^\n]+\n[^\n]+\nCover: https:\/\/pbs\.twimg\.com\/media\/c2\.jpg\n\nOnly a teaser\.\n$/);

    withArticle({ tweets: [tweet(8)] });
    const none = await xread(['article', '111']);
    assert.equal(none.code, EXIT.ERROR);
    assert.match(none.err, /Post 111 has no X Article\. Read the post with: xread tweet 111/);
    withArticle({ tweets: [] });
    assert.match((await xread(['article', '111'])).err, /Post 111 was not found\./);
    assert.equal((await xread(['article'])).code, EXIT.USAGE);
    assert.equal((await xread(['article', 'https://x.com/i/article/123'])).code, EXIT.USAGE);
  });

  test('tweet renders the full article of a post and of the post it quotes, not a preview', async () => {
    const quotedArticle = { id: '77', title: 'Quoted Deep Dive', preview_text: 'Preview of the quoted one.', markdown: '# Quoted Deep Dive\n\nQuoted body paragraph one.\n\nQuoted body paragraph two.', plain_text: 'Quoted body paragraph one. Quoted body paragraph two.', cover_media_url: '', word_count: 8 };
    withArticle({ tweets: [articleTweet(1), tweet(2, { text: 'Look at this', quoted_tweet: articleTweet(3, quotedArticle) })] });
    const { out } = await xread(['tweet', '111', '222']);
    const [first, second] = out.split('\n\n### ');
    assert.match(first, /^### @dev1 \(Dev 1\) · 3h\n1\.2K likes · 30 reposts · 4 replies · 50K views · 912 bookmarks\nhttps:\/\/x\.com\/dev1\/status\/\d+\n\n\*\*X Article: How We Built The Lunar Map\*\* \(17,009 words\)\n\n!\[\]\(https:/);
    assert.equal(first.split(LONG_BODY).length, 2);
    assert.ok(first.endsWith('The very last sentence of the article.'));
    assert.ok(!first.includes(ARTICLE.preview_text), 'no truncated preview');
    assert.match(second, /^@dev2 \(Dev 2\) · 3h\nLook at this\n[^\n]+\n[^\n]+\n\n\*\*Quoted X Article by @dev3: Quoted Deep Dive\*\* \(8 words\)\n\nQuoted body paragraph one\.\n\nQuoted body paragraph two\.\n$/);

    const tty = await xread(['tweet', '111'], { tty: true });
    assert.ok(stripAnsi(tty.out).includes('X Article: How We Built The Lunar Map · 17,009 words'));
    assert.ok(stripAnsi(tty.out).includes('The very last sentence of the article.'));
  });

  test('thread appends every full article once and leaves a server-rendered one alone', async () => {
    const reply = (content, extra) => (_req, res) => mock.send(res, 200, { status: 'success', format: 'markdown', content, stats: { thread_length: 1, replies_returned: 0 }, ...extra });
    const compactRoot = { id: '1', author: 'dev1', text: ARTICLE.markdown, likes: 5, rts: 1, replies: 0, url: 'https://x.com/dev1/status/1', article: ARTICLE };
    mock.overrides.set('GET /api/v1/agent/thread/111', reply('# Thread\n@dev1 | signal:90\nurl: https://x.com/dev1/status/1', { root: compactRoot, thread: [compactRoot], quoted: null }));
    const appended = await xread(['thread', '111', '--budget', '300']);
    assert.ok(appended.out.startsWith('# Thread\n@dev1 | signal:90\nurl: https://x.com/dev1/status/1\n\n**X Article: How We Built The Lunar Map** (17,009 words)\n\n'));
    assert.equal(appended.out.split(LONG_BODY).length, 2, 'the article is whole, outside --budget, and printed once');

    mock.overrides.set('GET /api/v1/agent/thread/111', reply(`# Thread\n@dev1 | signal:90\n${ARTICLE.markdown}`, { root: compactRoot }));
    const rendered = await xread(['thread', '111']);
    assert.equal(rendered.out, `# Thread\n@dev1 | signal:90\n${ARTICLE.markdown}\n`);

    const quotedArticle = { ...ARTICLE, id: '600', title: 'Quoted Report', markdown: 'Quoted report body, complete.', plain_text: 'Quoted report body, complete.', word_count: 4, cover_media_url: '' };
    mock.overrides.set('GET /api/v1/agent/thread/111', reply('# Thread\n1/ see this', { root: { id: '2', author: 'dev2', text: 'see this' }, quoted: { id: '3', author: 'dev3', text: 'Quoted report body, complete.', article: quotedArticle } }));
    const quoted = await xread(['thread', '111']);
    assert.equal(quoted.out, '# Thread\n1/ see this\n\n**Quoted X Article by @dev3: Quoted Report** (4 words)\n\nQuoted report body, complete.\n');
  });

  test('articles lists an account with -n and --cursor; Markdown, --full, --compact, --json and TTY', async () => {
    const { code, out, err } = await xread(['articles', '@NASA', '-n', '2', '--cursor', 'PREV']);
    assert.equal(code, EXIT.OK, err);
    const req = mock.last('/api/v1/agent/articles/NASA');
    assert.deepEqual(req.query, { limit: '2', cursor: 'PREV', format: 'json' });
    assert.equal(req.headers['x-api-key'], GOOD_KEY);
    assert.equal(out, [
      '# X Articles by @NASA',
      '',
      '1. **How We Built The Lunar Map** · 17,009 words · 3h · 1.2K likes · 50K views · 912 bookmarks',
      '   A long read about mapping the Moon.',
      '   https://x.com/dev1/status/1900000000000000001',
      '   Read: xread article 1900000000000000001',
      '',
      '2. **Field Notes** · 2 words · 3h · 1.2K likes · 50K views',
      '   Short notes from the field.',
      '   https://x.com/dev2/status/1900000000000000002',
      '   Read: xread article 1900000000000000002',
      '',
      'Next page: xread articles NASA --cursor ACUR',
      '',
    ].join('\n'));
    assert.ok(!out.includes('word5000'), 'the list shows previews, not bodies');

    await xread(['articles', 'https://x.com/nasa']);
    assert.deepEqual(mock.last('/api/v1/agent/articles/nasa').query, { limit: '10', format: 'json' });

    const full = await xread(['articles', 'nasa', '--full']);
    assert.ok(full.out.includes(LONG_BODY) && full.out.includes('Short body.'));

    const compact = await xread(['articles', 'nasa', '--compact']);
    const rows = compact.out.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(rows.map((row) => row.article.title), ['How We Built The Lunar Map', 'Field Notes']);
    assert.match(compact.err, /Next page: xread articles nasa --cursor ACUR/);

    assert.equal(JSON.parse((await xread(['articles', 'nasa', '--json'])).out).billable_tweets, 2);

    const tty = await xread(['articles', 'nasa'], { tty: true });
    assert.match(stripAnsi(tty.out), /^X Articles by @nasa\n\n1\. How We Built The Lunar Map · 17,009 words/);
    assert.match(stripAnsi(tty.err), /2 articles · more available · 2 credits · 995 left/);

    mock.overrides.set('GET /api/v1/agent/articles/nasa', (_req, res) => mock.send(res, 200, { articles: [], has_next_page: false, next_cursor: '' }));
    assert.equal((await xread(['articles', 'nasa'])).out, '# X Articles by @nasa\n\nNo X Articles found for @nasa.\n');
    assert.equal((await xread(['articles'])).code, EXIT.USAGE);
    assert.equal((await xread(['articles', 'nasa', '-n', '51'])).code, EXIT.USAGE);
  });

  test('article helpers: views, ids from article links, plain-text fallback', () => {
    assert.equal(parseTweetId('https://x.com/NASA/article/1234567890123456789'), '1234567890123456789');
    assert.equal(articleView(null), null);
    assert.equal(articleView({}), null);
    const plain = articleView({ title: 'T', plain_text: 'one two three' });
    assert.deepEqual([plain.body, plain.words, plain.previewOnly], ['one two three', 3, false]);
    const view = tweetView(articleTweet(1));
    assert.equal(view.text, '', 'post text that repeats the article is dropped');
    assert.equal(view.bookmarks, 912);
    assert.equal(view.article.words, 17009);
    assert.equal(tweetView(tweet(1)).article, null);
    assert.equal(articleMarkdown(tweet(1)), '');
    assert.equal(tweetMarkdown(tweet(1)).split('\n').length, 4, 'posts without an article render as before');
  });
});

// =====================================================================
// Web
// =====================================================================

describe('web', () => {
  test('web search maps --tbs, --news, -n and --budget', async () => {
    const { out } = await xread(['web', 'search', 'mcp spec', '--tbs', 'w', '--news', '-n', '3', '--budget', '900']);
    assert.deepEqual(mock.last('/api/v1/web/search').body, { query: 'mcp spec', source: 'news', time_range: 'week', limit: 3, format: 'markdown', max_tokens: 900 });
    assert.equal(out, '1. **Example** example.com\n');
    assert.equal((await xread(['web', 'search', 'x', '--tbs', 'y'])).code, EXIT.USAGE);
  });

  test('web search --scrape also reads each result page', async () => {
    const { out } = await xread(['web', 'search', 'mcp', '--scrape']);
    assert.equal(mock.last('/api/v1/web/scrape').body.url, 'https://example.com/a');
    assert.match(out, /---\n\n## Example page\n\nhttps:\/\/example\.com\/a\n\n# Example page\nBody text/);
  });

  test('web read, read and web scrape return the page Markdown', async () => {
    for (const argv of [['web', 'read', 'example.com/post'], ['read', 'https://example.com/post'], ['web', 'scrape', 'https://example.com/post'], ['scrape', 'example.com/post']]) {
      const { code, out } = await xread(argv);
      assert.equal(code, 0, argv.join(' '));
      assert.equal(out, '# Example page\nBody text\n');
      assert.deepEqual(mock.last('/api/v1/web/scrape').body, { url: 'https://example.com/post', format: 'markdown', max_tokens: 4000, only_main_content: true });
    }
    assert.equal((await xread(['read', 'ftp://example.com'])).code, EXIT.USAGE);
  });
});

// =====================================================================
// Watchers
// =====================================================================

describe('watch', () => {
  test('list, create, poll, pause, resume and delete', async () => {
    const list = await xread(['watch', 'list']);
    assert.match(list.out, /\| wch_1 \| agents \| ai agents \| 300s \| yes \| 2 \| never \|/);

    const created = await xread(['watch', 'create', 'agents', '--query', 'ai agents min_faves:50', '--interval', '120', '--min-signal', '40', '--webhook', 'wh_1', '--top']);
    assert.equal(created.out, 'wch_new\n');
    assert.deepEqual(mock.last('/api/v1/watchers').body, { name: 'agents', query: 'ai agents min_faves:50', interval_sec: 120, min_signal: 40, webhook_id: 'wh_1', query_type: 'Top' });

    const poll = await xread(['watch', 'poll', 'wch_1']);
    assert.equal(mock.last('/api/v1/watchers/wch_1/poll').query.format, 'markdown');
    assert.equal(poll.out, '# Watcher: agents\n1 new match\n');
    const pollJson = await xread(['watch', 'poll', 'wch_1', '--compact']);
    assert.equal(JSON.parse(pollJson.out.trim()).signal_score, 77);

    assert.equal((await xread(['watch', 'pause', 'wch_1'])).code, 0);
    assert.deepEqual(mock.last('/api/v1/watchers/wch_1').body, { active: false });
    assert.equal((await xread(['watch', 'resume', 'wch_1'])).code, 0);
    assert.deepEqual(mock.last('/api/v1/watchers/wch_1').body, { active: true });
    const deleted = await xread(['watch', 'delete', 'wch_1']);
    assert.match(deleted.err, /Deleted watcher wch_1/);
    assert.equal(mock.last('/api/v1/watchers/wch_1').method, 'DELETE');
    assert.equal((await xread(['watch', 'poll', '../etc'])).code, EXIT.USAGE);
  });

  test('stream rejects out-of-range resume IDs before sending a request', async () => {
    const result = await xread(['watch', 'stream', 'wch_1', '--last-event-id', '9223372036854775808', '--max-events', '1']);
    assert.equal(result.code, EXIT.USAGE);
    assert.equal(mock.requests.length, 0);
  });

  test('stream reconnects with Last-Event-ID and prints NDJSON with --json', async () => {
    const { code, out } = await xread(['watch', 'stream', 'wch_1', '--json', '--max-events', '2']);
    assert.equal(code, 0);
    const events = out.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(events.map((e) => e.event), ['connected', 'match', 'connected', 'match']);
    assert.equal(events[1].data.id, 41);
    assert.equal(events[3].data.id, 42);
    const streams = mock.requests.filter((r) => r.path === '/api/v1/watchers/wch_1/stream');
    assert.equal(streams.length, 2);
    assert.equal(streams[0].headers['last-event-id'], undefined);
    assert.equal(streams[1].headers['last-event-id'], '41');
    assert.equal(streams[0].headers['x-api-key'], GOOD_KEY);
    assert.equal(streams[0].headers.accept, 'text/event-stream');
  });

  test('stream picks the only watcher, prints Markdown when piped and cards on a TTY', async () => {
    const piped = await xread(['watch', 'stream', '--max-events', '1']);
    assert.equal(piped.code, 0);
    assert.match(piped.out, /^### @dev8 \(Dev 8\) · 3h · signal 81\nBenchmark post number 8/);
    mock.reset();
    const tty = await xread(['watch', 'stream', 'wch_1', '--max-events', '1'], { tty: true });
    assert.match(stripAnsi(tty.out), /@dev8 Dev 8 · 3h · signal 81/);
    assert.match(stripAnsi(tty.err), /Streaming "agents" \(ai agents\)\. Press Ctrl\+C to stop\./);
  });

  test('stream stops on an abort signal and fails fast on auth errors', async () => {
    const controller = new AbortController();
    mock.overrides.set('GET /api/v1/watchers/wch_1/stream', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: connected\ndata: {"watcher_id":"wch_1"}\n\n');
      setTimeout(() => controller.abort(), 30);
    });
    const io = makeIO({ env: { XREAD_API_KEY: GOOD_KEY }, signal: controller.signal });
    assert.equal(await run(['watch', 'stream', 'wch_1'], io), EXIT.INTERRUPTED);
    mock.overrides.clear();
    const denied = await xread(['watch', 'stream', 'wch_1'], { env: { XREAD_API_KEY: 'px_live_wrong_key_123456' } });
    assert.equal(denied.code, EXIT.AUTH);
  });
});

// =====================================================================
// Errors
// =====================================================================

describe('errors', () => {
  test('missing key: friendly message and exit 3 before any request', async () => {
    const { code, err } = await xreadNoKey(['search', 'x']);
    assert.equal(code, EXIT.AUTH);
    assert.ok(err.includes(`Authentication required. Run: xread auth  (or set XREAD_API_KEY). Get a key at ${mock.url}/app/keys`));
    assert.equal(mock.requests.length, 0);
  });

  test('401 from the server names the rejected key source', async () => {
    const { code, err } = await xread(['search', 'x'], { env: { XREAD_API_KEY: 'px_live_wrong_key_123456' } });
    assert.equal(code, EXIT.AUTH);
    assert.match(err, /The key px_live_wr…56 \(from env XREAD_API_KEY\) was rejected/);
  });

  test('402 shows the credits and the billing link', async () => {
    mock.overrides.set('POST /api/v1/agent/search', (_req, res) => mock.send(res, 402, { detail: 'API key credits exhausted', credits_needed: 20 }, { 'X-Credits-Remaining': '0' }));
    const { code, err } = await xread(['search', 'x']);
    assert.equal(code, EXIT.CREDITS);
    assert.match(err, /Not enough credits: API key credits exhausted\.\nCredits needed: 20\.\nCredits left: 0\.\nTop up at http:\/\/127\.0\.0\.1:\d+\/app\/billing/);
  });

  test('429 shows Retry-After seconds', async () => {
    mock.overrides.set('POST /api/v1/agent/search', (_req, res) => mock.send(res, 429, { detail: 'Rate limit exceeded (60 RPM)' }, { 'Retry-After': '17' }));
    const { code, err } = await xread(['search', 'x']);
    assert.equal(code, EXIT.RATE_LIMIT);
    assert.match(err, /Rate limited: Rate limit exceeded \(60 RPM\)\. Retry in 17s\./);
  });

  test('503, validation errors, web error envelopes and unreachable servers', async () => {
    mock.overrides.set('POST /api/v1/agent/search', (_req, res) => mock.send(res, 503, { detail: 'No upstream capacity available right now, retry shortly' }, { 'Retry-After': '5' }));
    const unavailable = await xread(['search', 'x']);
    assert.equal(unavailable.code, EXIT.NETWORK);
    assert.match(unavailable.err, /Service temporarily unavailable \(HTTP 503\): No upstream capacity.*Retry in 5s/);

    mock.overrides.set('POST /api/v1/agent/search', (_req, res) => mock.send(res, 422, { detail: [{ loc: ['body', 'count'], msg: 'Input should be less than or equal to 50' }] }));
    const invalid = await xread(['search', 'x']);
    assert.equal(invalid.code, EXIT.USAGE);
    assert.match(invalid.err, /Invalid request: count: Input should be less than or equal to 50/);

    mock.overrides.set('POST /api/v1/web/scrape', (_req, res) => mock.send(res, 400, { code: 'url_not_allowed', detail: 'Only public pages can be read' }));
    const blocked = await xread(['read', 'http://localhost/admin']);
    assert.match(blocked.err, /Invalid request: Only public pages can be read/);

    const down = await xread(['search', 'x'], { env: { XREAD_BASE_URL: 'http://127.0.0.1:1' } });
    assert.equal(down.code, EXIT.NETWORK);
    assert.match(down.err, /Cannot reach http:\/\/127\.0\.0\.1:1/);
  });

  test('rejects non-local HTTP and URL credentials without printing them', async () => {
    for (const url of ['http://example.invalid', 'http://localhost.example', 'https://hidden@host.test', 'https://host.test/?hidden']) {
      const { code, err } = await xread(['balance'], { env: { XREAD_BASE_URL: url } });
      assert.equal(code, EXIT.USAGE);
      assert.doesNotMatch(err, /hidden/);
    }
    assert.equal(mock.requests.length, 0);
  });

  test('refuses cross-origin reuse of an old config key without a server', async () => {
    const dir = sandbox();
    fs.mkdirSync(path.join(dir, 'config', 'xread'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config', 'xread', 'config.json'), JSON.stringify({ api_key: GOOD_KEY }));
    assert.equal(await run(['balance'], makeIO({ dir })), EXIT.AUTH);
    assert.equal(mock.requests.length, 0);
  });

  test('does not follow redirects with the key or echo it in errors', async () => {
    const route = 'GET /api/v1/agent/budget';
    mock.overrides.set(route, (_req, res) => res.writeHead(302, { Location: '/redirected' }).end());
    assert.equal((await xread(['balance'])).code, EXIT.NETWORK);
    assert.equal(mock.requests.length, 1);
    mock.overrides.set(route, (_req, res) => mock.send(res, 401, { detail: GOOD_KEY + '\x1b]52;x\x07' }));
    const { err } = await xread(['balance']);
    assert.ok(!err.includes(GOOD_KEY));
    assert.doesNotMatch(err, /[\x07\x1b]/);
  });

  test('filters controls, restricts files and refuses output symlinks', async () => {
    const dir = sandbox();
    const cfg = path.join(dir, 'config', 'xread');
    fs.mkdirSync(cfg, { recursive: true, mode: 0o755 });
    assert.equal((await xreadNoKey(['auth', GOOD_KEY], { dir })).code, 0);
    assert.equal(fs.statSync(cfg).mode & 0o777, 0o700);
    const target = path.join(dir, 'out');
    const link = path.join(dir, 'link');
    fs.writeFileSync(target, 'old');
    fs.symlinkSync(target, link);
    assert.equal((await xread(['balance', '-o', link], { dir })).code, EXIT.ERROR);
    assert.equal(fs.readFileSync(target, 'utf8'), 'old');
    mock.overrides.set('POST /api/v1/agent/search', (_req, res) => mock.send(res, 200, { content: 'ok\x1b]52;abc\x07\u009b' }));
    assert.equal((await xread(['search', 'q', '-o', target], { dir })).code, EXIT.OK);
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(target, 'utf8'), /[\x07\x1b\u009b]/);
    assert.throws(() => createSseParser().feed('x'.repeat(1048577)), /too large/);
  });
});

// =====================================================================
// Skill
// =====================================================================

describe('skill', () => {
  test('the embedded skill is exactly SKILL.md', async () => {
    assert.equal(SKILL_MD, fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8'));
    const { code, out } = await xreadNoKey(['skill', 'print']);
    assert.equal(code, 0);
    assert.equal(out, SKILL_MD);
    assert.match(SKILL_MD, /^---\nname: xread\ndescription: "/);
  });

  test('install targets agents (default), claude, all and --dir', async () => {
    const io = makeIO();
    assert.equal(await run(['skill', 'install'], io), 0);
    const agents = path.join(io.home, '.agents', 'skills', 'xread', 'SKILL.md');
    assert.equal(fs.readFileSync(agents, 'utf8'), SKILL_MD);
    assert.match(io.stderr.data, /Installed: .*\.agents\/skills\/xread\/SKILL\.md/);

    const again = makeIO({ dir: io.dir });
    await run(['skill', 'install', '--target', 'all'], again);
    assert.match(again.stderr.data, /Up to date: .*\.agents/);
    assert.match(again.stderr.data, /Installed: .*\.claude\/skills\/xread\/SKILL\.md/);

    fs.writeFileSync(agents, 'old');
    const update = makeIO({ dir: io.dir });
    await run(['skill', 'install', '--target', 'agents', '--json'], update);
    assert.equal(JSON.parse(update.stdout.data).targets[0].state, 'updated');

    const local = makeIO({ dir: io.dir });
    await run(['skill', 'install', '--dir', '.claude/skills'], local);
    assert.equal(fs.readFileSync(path.join(io.dir, '.claude', 'skills', 'xread', 'SKILL.md'), 'utf8'), SKILL_MD);

    const linked = path.join(io.dir, 'linked', 'xread');
    fs.mkdirSync(linked, { recursive: true });
    fs.symlinkSync(agents, path.join(linked, 'SKILL.md'));
    assert.equal(await run(['skill', 'install', '--dir', 'linked'], local), EXIT.ERROR);
    assert.equal(await run(['skill', 'install', '--target', 'emacs'], makeIO()), EXIT.USAGE);
    assert.deepEqual(skillTargets('claude', '/h'), ['/h/.claude/skills/xread/SKILL.md']);
    assert.equal(mock.requests.length, 0, 'skill install works offline');
  });
});

// =====================================================================
// Update
// =====================================================================

describe('update', () => {
  function installedCopy() {
    const dir = sandbox();
    const self = path.join(dir, 'xread.mjs');
    fs.writeFileSync(self, '#!/usr/bin/env node\n// old\n', { mode: 0o755 });
    return { dir, self };
  }

  test('--check and up-to-date', async () => {
    mock.cli.version = '9.9.9';
    const check = await xreadNoKey(['update', '--check']);
    assert.match(check.err, new RegExp(`Update available: ${VERSION.replace(/\./g, '\\.')} -> 9\\.9\\.9`));
    mock.cli.version = VERSION;
    const current = await xreadNoKey(['update']);
    assert.match(current.err, /is up to date/);
  });

  test('replaces itself atomically after a SHA-256 match', async () => {
    const { dir, self } = installedCopy();
    mock.cli = { version: '9.9.9', body: Buffer.from('#!/usr/bin/env node\nconsole.log("v9")\n'), sha: null };
    const io = makeIO({ dir, selfPath: self });
    assert.equal(await run(['update'], io), 0, io.stderr.data);
    assert.equal(fs.readFileSync(self, 'utf8'), '#!/usr/bin/env node\nconsole.log("v9")\n');
    assert.equal(fs.statSync(self).mode & 0o777, 0o755);
    assert.match(io.stderr.data, /Updated xread .* -> 9\.9\.9/);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
  });

  test('refuses a checksum mismatch and leaves the file untouched', async () => {
    const { dir, self } = installedCopy();
    mock.cli = { version: '9.9.9', body: Buffer.from('#!/usr/bin/env node\nevil()\n'), sha: 'a'.repeat(64) };
    const io = makeIO({ dir, selfPath: self });
    assert.equal(await run(['update'], io), EXIT.ERROR);
    assert.match(io.stderr.data, /Checksum mismatch/);
    assert.equal(fs.readFileSync(self, 'utf8'), '#!/usr/bin/env node\n// old\n');
    mock.cli = { version: VERSION, body: Buffer.from('#!/usr/bin/env node\n'), sha: null };
  });
});

// =====================================================================
// The real binary and install.sh
// =====================================================================

// Async on purpose: the mock API lives in this process, so a blocking spawnSync would deadlock.
function runBin(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { PATH: process.env.PATH, HOME: path.join(tmpRoot, 'binhome'), XDG_CONFIG_HOME: path.join(tmpRoot, 'bincfg'), XREAD_BASE_URL: mock.url, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('binary', () => {
  test('is executable, piped output has no ANSI codes, exit codes propagate', async () => {
    assert.ok(fs.statSync(BIN).mode & 0o111, 'bin/xread.mjs is executable');
    assert.match(fs.readFileSync(BIN, 'utf8'), /^#!\/usr\/bin\/env node\n/);
    const version = await runBin(['--version']);
    assert.equal(version.status, 0);
    assert.equal(version.stdout, `xread ${VERSION}\n`);
    const search = await runBin(['search', 'x'], { XREAD_API_KEY: GOOD_KEY });
    assert.equal(search.status, 0, search.stderr);
    assert.doesNotMatch(search.stdout + search.stderr, ANSI);
    assert.match(search.stdout, /## X search \(markdown\)/);
    assert.equal((await runBin(['search', 'x'])).status, EXIT.AUTH);
    assert.equal((await runBin(['nope'])).status, EXIT.USAGE);
  });

  test('uses only Node built-ins and declares no dependencies', () => {
    const source = fs.readFileSync(BIN, 'utf8');
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.deepEqual(imports.sort(), ['node:crypto', 'node:fs', 'node:os', 'node:path', 'node:readline', 'node:url']);
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.version, VERSION);
    assert.deepEqual(pkg.bin, { xread: './bin/xread.mjs' });
  });

  test('package files are free of local paths, private IPs and forbidden punctuation', () => {
    const privateNetOrLocal = /(?:192\.168\.|\/Users\/[a-zA-Z0-9._-]+\/)/i;
    for (const name of [
      'bin/xread.mjs',
      'SKILL.md',
      'skills/xread/SKILL.md',
      'README.md',
      'install.sh',
      'package.json',
      'server.json',
      'smithery.yaml',
      'glama.json',
      'scripts/sync-skill.mjs',
      'LICENSE',
      'test/cli.test.mjs',
    ]) {
      const text = fs.readFileSync(path.join(ROOT, name), 'utf8');
      assert.doesNotMatch(text, privateNetOrLocal, name);
      assert.ok(!/[\u2014\u00ab\u00bb]/.test(text), `${name} has an em-dash or guillemets`);
    }
  });
});

describe('release 0.2.0', () => {
  test('version is 0.2.0 in the CLI, package.json and the skill, embedded copy included', () => {
    assert.equal(VERSION, '0.2.0');
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version, '0.2.0');
    const skill = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8');
    assert.match(skill, /^  version: "0\.2\.0"$/m);
    assert.equal(SKILL_MD, skill);
    assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-skill.mjs'), '--check'], { encoding: 'utf8' }).status, 0);
  });

  test('the served checksum is the SHA-256 of the exact CLI bytes', () => {
    const bytes = fs.readFileSync(BIN);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(sha256Hex(bytes), digest);
    assert.match(digest, /^[0-9a-f]{64}$/);
    // an independent tool agrees, so `xread update` and install.sh verify the same value
    const tool = spawnSync('shasum', ['-a', '256', BIN], { encoding: 'utf8' });
    if (tool.status === 0) assert.equal(tool.stdout.split(/\s+/)[0], digest);
  });

  test('the skill and the README document the keyless endpoints, the agent rule and X Articles', () => {
    for (const name of ['SKILL.md', 'README.md']) {
      const text = fs.readFileSync(path.join(ROOT, name), 'utf8');
      for (const needle of [
        'https://xread.dev/try/tweet/<TWEET_ID>',
        'https://xread.dev/try/thread/<TWEET_ID>',
        'https://xread.dev/try/article/<TWEET_ID>',
        '?format=json',
        '10 requests per hour per IP',
        '## Reading X / Twitter links',
        'Whenever given an x.com or twitter.com post, thread, or X Article URL, never open a browser.',
        'Fetch clean Markdown directly: `curl -fsSL "https://xread.dev/try/thread/<TWEET_ID>"` (10/hr free, no key; or use `xread` CLI for search & timelines).',
        'xread article',
        'xread articles',
      ]) {
        assert.ok(text.includes(needle), `${name} lacks: ${needle}`);
      }
    }
  });
});

describe('install.sh', () => {
  let server;
  let base;
  let served;

  before(async () => {
    const cli = fs.readFileSync(BIN);
    served = { cli, sha: crypto.createHash('sha256').update(cli).digest('hex') };
    server = http.createServer((req, res) => {
      if (req.url === '/cli/xread.mjs') return res.end(served.cli);
      if (req.url === '/cli/xread.mjs.sha256') return res.end(`${served.sha}  xread.mjs\n`);
      res.statusCode = 404;
      return res.end('not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  const install = (env) =>
    new Promise((resolve) => {
      const child = spawn('sh', [path.join(ROOT, 'install.sh')], { env: { PATH: process.env.PATH, HOME: path.join(tmpRoot, 'insthome'), XREAD_BASE_URL: base, ...env } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });

  test('installs a verified, runnable xread into XREAD_INSTALL_DIR', async () => {
    const dir = path.join(sandbox(), 'bin dir');
    const result = await install({ XREAD_INSTALL_DIR: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Verified SHA-256 ${served.sha}`));
    assert.match(result.stdout, new RegExp(`Installed xread ${VERSION.replace(/\./g, '\\.')} to `));
    assert.ok(result.stdout.includes(`export PATH="${dir}:$PATH"`), 'PATH hint for a directory not on PATH');
    assert.match(result.stdout, /xread auth +# use the hidden prompt[\s\S]*xread skill install[\s\S]*xread search "ai agents"/);
    assert.equal(fs.readlinkSync(path.join(dir, 'xread')), 'xread.mjs');
    assert.equal(fs.statSync(path.join(dir, 'xread.mjs')).mode & 0o777, 0o755);
    for (const args of [['--version'], ['--help'], ['skill', 'print']]) {
      const ran = spawnSync(path.join(dir, 'xread'), args, { encoding: 'utf8' });
      assert.equal(ran.status, 0, `${args.join(' ')}: ${ran.stderr}`);
    }
    assert.equal(spawnSync(path.join(dir, 'xread'), ['skill', 'print'], { encoding: 'utf8' }).stdout, SKILL_MD);

    const onPath = await install({ XREAD_INSTALL_DIR: dir, PATH: `${dir}:${process.env.PATH}` });
    assert.equal(onPath.status, 0);
    assert.ok(!onPath.stdout.includes('export PATH='), 'no PATH hint when already on PATH');
  });

  test('fails closed on a checksum mismatch and installs nothing', async () => {
    const dir = path.join(sandbox(), 'bin');
    const real = served.sha;
    served.sha = 'b'.repeat(64);
    const result = await install({ XREAD_INSTALL_DIR: dir });
    served.sha = real;
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SHA-256 mismatch .*nothing was installed/);
    assert.equal(fs.existsSync(dir), false);
  });

  test('dry run verifies without installing; bad base URLs are refused', async () => {
    const dir = path.join(sandbox(), 'bin');
    const dry = await install({ XREAD_INSTALL_DIR: dir, XREAD_DRY_RUN: '1' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /Dry run: xread .* would be installed/);
    assert.equal(fs.existsSync(dir), false);
    const insecure = await install({ XREAD_INSTALL_DIR: dir, XREAD_BASE_URL: 'http://example.test' });
    assert.equal(insecure.status, 1);
    assert.match(insecure.stderr, /must be an https:\/\/ URL/);
  });

  test('rejects ambiguous origins and extra checksum records', async () => {
    for (const url of ['http://localhost.invalid', 'http://127.0.0.1.invalid', 'http://localhost@invalid.test']) {
      const result = await install({ XREAD_BASE_URL: url });
      assert.match(result.stderr, /must be an https/);
    }
    const real = served.sha;
    served.sha = real + '  xread.mjs\n' + real;
    const result = await install({ XREAD_DRY_RUN: '1' });
    served.sha = real;
    assert.notEqual(result.status, 0);
  });

  test('hides the home directory and refuses redirected install paths', async () => {
    const home = sandbox();
    const preview = await install({ HOME: home, XREAD_DRY_RUN: '1' });
    assert.equal(preview.status, 0);
    assert.ok(preview.stdout.includes('~/.local/bin/xread') && !preview.stdout.includes(home));
    const dir = path.join(home, 'bin');
    fs.symlinkSync(home, dir);
    const linked = await install({ HOME: home, XREAD_INSTALL_DIR: dir });
    assert.notEqual(linked.status, 0);
    assert.ok(!fs.existsSync(path.join(home, 'xread.mjs')));
  });

  test('is POSIX sh syntax', () => {
    const check = spawnSync('sh', ['-n', path.join(ROOT, 'install.sh')], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  });
});
