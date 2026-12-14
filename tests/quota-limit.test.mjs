import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createQuotaLimitTracker,
  parseApiErrorNotice,
  parseQuotaNotice,
  parseTerminalNotice,
  parseUnavailableNotice,
} from '../quota-limit.ts';
import { sessionParams, setupFakeAgy, withHost } from './host-bridge-fixture.mjs';

const agentFixture = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url));
const NOTICE = '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h53m16s.\n';
const UNAVAILABLE_503 = '\n⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-xhigh on the server)\n';
const RESET_MS = ((2 * 60 + 53) * 60 + 16) * 1000;

test('parseQuotaNotice reads agy quota notices and their reset time', () => {
  assert.deepEqual(parseQuotaNotice(NOTICE, 1_000), {
    message: NOTICE.trim(),
    resetsAtMs: 1_000 + RESET_MS,
  });
  assert.equal(parseQuotaNotice('⚠️ Model quota exceeded. Resets in 1d 2h', 0).resetsAtMs, 26 * 3_600_000);
  assert.equal(parseQuotaNotice('⚠ Individual quota reached.', 0).resetsAtMs, null);
  for (const ambiguous of [
    '⚠ Quota exceeded. Resets in 5ms.',
    '⚠ Quota exceeded. Resets in 2 months.',
    '⚠ Quota exceeded. Resets in 1st cycle.',
    '⚠ Quota exceeded. Resets in 2 hours 30 minutes.',
    '⚠ Quota exceeded. Resets in 2h 30 months.',
    `⚠ Quota exceeded. Resets in ${'9'.repeat(25)}d.`,
    `⚠ Quota exceeded. Resets in ${'9'.repeat(310)}s.`,
    '⚠ Quota exceeded. Resets in 366d.',
  ]) {
    const parsed = parseQuotaNotice(ambiguous, 1_700_000_000_000);
    assert.ok(parsed, ambiguous);
    assert.equal(parsed.resetsAtMs, null, ambiguous);
  }
  for (const text of [
    'Quota for Gemini is at 98%, it resets in 2h. Continuing.',
    '⚠ The build failed.',
    '⚠ Quota check passed.',
    `⚠ quota ${'x'.repeat(700)}`,
    '',
  ]) {
    assert.equal(parseQuotaNotice(text, 0), null, text);
  }
});

test('parseUnavailableNotice reads agy transient 5xx notices and ignores 4xx and prose', () => {
  assert.deepEqual(parseUnavailableNotice(UNAVAILABLE_503), {
    message: UNAVAILABLE_503.trim(),
    httpStatusCode: 503,
    providerCode: 'service_unavailable',
  });
  for (const [input, httpStatusCode, providerCode] of [
    ['⚠ INTERNAL (code 500): Internal error encountered.', 500, 'server_error'],
    ['⚠ BAD_GATEWAY (code 502): upstream connect error.', 502, 'bad_gateway'],
    ['⚠ DEADLINE_EXCEEDED (code 504): Request timed out.', 504, 'deadline_exceeded'],
    ['⚠️ SERVICE_UNAVAILABLE (code 503): backend unavailable.', 503, 'service_unavailable'],
    ['⚠ Our servers are experiencing high traffic right now, please try again in a minute. (HTTP 503)', 503, 'service_unavailable'],
    ['⚠ Gateway timeout (HTTP/2 504).', 504, 'deadline_exceeded'],
    ['⚠ Internal server error (status 500).', 500, 'server_error'],
    ['⚠ INTERNAL (code 500): Internal error.\nRequest ID: abc', 500, 'server_error'],
  ]) {
    assert.deepEqual(parseUnavailableNotice(input), {
      message: input.trim(),
      httpStatusCode,
      providerCode,
    }, input);
  }
  for (const ignored of [
    '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
    '⚠ NOT_FOUND (code 404): Requested entity was not found.',
    '⚠ UNAUTHENTICATED (code 401): Invalid credentials.',
    '⚠ PERMISSION_DENIED (code 403): Access denied.',
    '⚠ RESOURCE_EXHAUSTED (code 429): Rate limit exceeded.',
    '⚠ UNAVAILABLE (code 400): bad request.',
    '⚠ UNAVAILABLE (code 501): not implemented.',
    '⚠ INTERNAL (code 429): rate limited.',
    '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found',
    '⚠ Build failed with exit code 500.',
    '⚠ High traffic test failed with exit code 503.',
    '⚠ High traffic test failed with exit status 503.',
    '⚠ High traffic worker exited with code 503.',
    '⚠ High traffic worker exited with status 503.',
    '⚠ Our server build log: error code 503 observed in test fixture.',
    '⚠ Local dev server returned HTTP 503 on /health.',
    '⚠ Service unavailable: port 5000 failed.',
    '⚠ Service unavailable (code 5030).',
    '⚠ Warning: request failed.\nUpstream returned UNAVAILABLE (code 503).',
    '⚠ I got a UNAVAILABLE (code 503) error in curl.',
    '⚠ I got UNAVAILABLE (code 503): retrying later',
    '⚠ UNAVAILABLE (code 503) happened earlier while testing.',
    '⚠️ Note: the API returned INTERNAL (code 500) so I skipped the deploy; everything else is done.',
    '⚠ Done. Fixed the 503 handler: previously returned UNAVAILABLE (code 503) for valid ids.',
    '⚠ INVALID_ARGUMENT (code 400): upstream service is unavailable (HTTP 503)',
    '⚠ FAILED_PRECONDITION (code 400): backend returned (UNAVAILABLE (code 503): down)',
    '⚠ failed to construct executor: upstream service is unavailable (HTTP 503)',
    'Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-xhigh on the server)',
    `⚠ UNAVAILABLE (code 503): ${'x'.repeat(600)}`,
    '',
  ]) {
    assert.equal(parseUnavailableNotice(ignored), null, ignored);
  }
});

test('parseApiErrorNotice classifies canonical gRPC 4xx/501 and executor notices and ignores mismatched pairs or prose', () => {
  const RETRYABLE_CATEGORIES = new Set(['internal', 'overloaded', 'connection-failed', 'stream-disconnected']);
  const RETRYABLE_5XX_CODES = new Set([500, 502, 503, 504]);
  for (const [input, category, httpStatusCode, providerCode] of [
    ['⚠ NOT_FOUND (code 404): Requested entity was not found.', 'bad-request', 404, 'not_found'],
    ['⚠️ NOT_FOUND (code: 404): Requested entity was not found.\nRequest ID: abc', 'bad-request', 404, 'not_found'],
    ['⚠ Request failed. (NOT_FOUND (code 404): Requested entity was not found.)', 'bad-request', 404, 'not_found'],
    ['⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.', 'bad-request', 400, 'invalid_argument'],
    ['⚠ FAILED_PRECONDITION (code 400): User location is not supported.', 'bad-request', 400, 'failed_precondition'],
    ['⚠ OUT_OF_RANGE (code 400): Offset exceeds buffer length.', 'bad-request', 400, 'out_of_range'],
    ['⚠ UNAUTHENTICATED (code 401): Invalid credentials.', 'unauthorized', 401, 'unauthenticated'],
    ['⚠ PERMISSION_DENIED (code 403): Access denied.', 'unauthorized', 403, 'permission_denied'],
    ['⚠ ALREADY_EXISTS (code 409): Resource already exists.', 'bad-request', 409, 'already_exists'],
    ['⚠ ABORTED (code 409): Concurrent modification.', 'bad-request', 409, 'aborted'],
    ['⚠ RESOURCE_EXHAUSTED (code 429): Rate limit exceeded.', 'rate-limit', 429, 'resource_exhausted'],
    ['⚠ UNIMPLEMENTED (code 501): Method is not implemented.', 'unknown', 501, 'unimplemented'],
    ['⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found', 'bad-request', null, 'executor_init_failed'],
  ]) {
    const parsed = parseApiErrorNotice(input);
    assert.deepEqual(parsed, {
      message: input.trim(),
      category,
      httpStatusCode,
      providerCode,
    }, input);
    assert.equal(RETRYABLE_CATEGORIES.has(parsed.category), false, `${input}: must never emit a 5xx/overload retry category`);
    assert.equal(RETRYABLE_5XX_CODES.has(parsed.httpStatusCode), false, `${input}: must never emit a 5xx retry HTTP code`);
  }
  for (const ignored of [
    'NOT_FOUND (code 404): Requested entity was not found.',
    '⚠ not_found (code 404): lowercase prose.',
    '⚠ UNAVAILABLE (code 503): No capacity available.',
    '⚠ UNAVAILABLE (code 503): upstream returned (NOT_FOUND (code 404): missing)',
    '⚠ INTERNAL (code 500): Internal error.',
    '⚠ UNAVAILABLE (code 400): bad request.',
    '⚠ UNAVAILABLE (code 501): not implemented.',
    '⚠ INTERNAL (code 429): rate limited.',
    '⚠ NOT_FOUND (code 401): mismatched code.',
    '⚠ INVALID_ARGUMENT (code 404): mismatched code.',
    '⚠ Build failed with exit code 404.',
    '⚠ Local dev server returned HTTP 404 on /health.',
    '⚠ Warning: request failed.\nUpstream returned NOT_FOUND (code 404).',
    '⚠ I got a NOT_FOUND (code 404) error in curl.',
    '⚠ Note: NOT_FOUND (code 404): file missing in repo',
    '⚠ NOT_FOUND (code 404) happened earlier while testing.',
    '⚠️ Note: the API returned PERMISSION_DENIED (code 403) so I skipped the deploy; everything else is done.',
    '⚠ Done. Fixed the 404 handler: previously returned NOT_FOUND (code 404) for valid ids.',
    '⚠ The agent said: failed to construct executor: foo',
    '⚠ failed to construct executor:   ',
    `⚠ NOT_FOUND (code 404): ${'x'.repeat(600)}`,
    '',
  ]) {
    assert.equal(parseApiErrorNotice(ignored), null, ignored);
  }
});

test('parseTerminalNotice discriminates quota, transient 5xx, and structured API error notices', () => {
  assert.deepEqual(parseTerminalNotice(NOTICE, 1_000), {
    kind: 'quota',
    message: NOTICE.trim(),
    resetsAtMs: 1_000 + RESET_MS,
  });
  assert.deepEqual(parseTerminalNotice(UNAVAILABLE_503, 1_000), {
    kind: 'unavailable',
    message: UNAVAILABLE_503.trim(),
    httpStatusCode: 503,
    providerCode: 'service_unavailable',
  });
  assert.deepEqual(parseTerminalNotice('⚠ Individual quota reached (code 503). Resets in 1h.', 1_000), {
    kind: 'quota',
    message: '⚠ Individual quota reached (code 503). Resets in 1h.',
    resetsAtMs: 1_000 + 3_600_000,
  });
  assert.deepEqual(parseTerminalNotice('⚠ UNAVAILABLE (code 503): Failed to fetch quota limit from backend.', 1_000), {
    kind: 'unavailable',
    message: '⚠ UNAVAILABLE (code 503): Failed to fetch quota limit from backend.',
    httpStatusCode: 503,
    providerCode: 'service_unavailable',
  });
  assert.deepEqual(parseTerminalNotice('⚠ INTERNAL (code 500): quota service exhausted its retries.', 1_000), {
    kind: 'unavailable',
    message: '⚠ INTERNAL (code 500): quota service exhausted its retries.',
    httpStatusCode: 500,
    providerCode: 'server_error',
  });
  assert.deepEqual(parseTerminalNotice('⚠ NOT_FOUND (code 404): quota limit config not found.', 1_000), {
    kind: 'api-error',
    message: '⚠ NOT_FOUND (code 404): quota limit config not found.',
    category: 'bad-request',
    httpStatusCode: 404,
    providerCode: 'not_found',
  });
  assert.deepEqual(parseTerminalNotice('⚠ Individual quota reached. (RESOURCE_EXHAUSTED (code 429))', 1_000), {
    kind: 'quota',
    message: '⚠ Individual quota reached. (RESOURCE_EXHAUSTED (code 429))',
    resetsAtMs: null,
  });
  assert.deepEqual(parseTerminalNotice('⚠ RESOURCE_EXHAUSTED (code 429): Rate limit exceeded.', 1_000), {
    kind: 'api-error',
    message: '⚠ RESOURCE_EXHAUSTED (code 429): Rate limit exceeded.',
    category: 'rate-limit',
    httpStatusCode: 429,
    providerCode: 'resource_exhausted',
  });
  assert.deepEqual(parseTerminalNotice('⚠ Individual quota reached.', 1_000), {
    kind: 'quota',
    message: '⚠ Individual quota reached.',
    resetsAtMs: null,
  });
  assert.deepEqual(parseTerminalNotice('⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.', 1_000), {
    kind: 'api-error',
    message: '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
    category: 'bad-request',
    httpStatusCode: 400,
    providerCode: 'invalid_argument',
  });
  assert.deepEqual(parseTerminalNotice('⚠ INVALID_ARGUMENT (code 400): upstream service is unavailable (HTTP 503)', 1_000), {
    kind: 'api-error',
    message: '⚠ INVALID_ARGUMENT (code 400): upstream service is unavailable (HTTP 503)',
    category: 'bad-request',
    httpStatusCode: 400,
    providerCode: 'invalid_argument',
  });
  assert.deepEqual(parseTerminalNotice('⚠ FAILED_PRECONDITION (code 400): backend returned UNAVAILABLE (code 503)', 1_000), {
    kind: 'api-error',
    message: '⚠ FAILED_PRECONDITION (code 400): backend returned UNAVAILABLE (code 503)',
    category: 'bad-request',
    httpStatusCode: 400,
    providerCode: 'failed_precondition',
  });
  assert.deepEqual(parseTerminalNotice('⚠ FAILED_PRECONDITION (code 400): backend returned (UNAVAILABLE (code 503): down)', 1_000), {
    kind: 'api-error',
    message: '⚠ FAILED_PRECONDITION (code 400): backend returned (UNAVAILABLE (code 503): down)',
    category: 'bad-request',
    httpStatusCode: 400,
    providerCode: 'failed_precondition',
  });
  assert.deepEqual(parseTerminalNotice('⚠ NOT_FOUND (code 404): quota limit resets in 1h', 1_000), {
    kind: 'api-error',
    message: '⚠ NOT_FOUND (code 404): quota limit resets in 1h',
    category: 'bad-request',
    httpStatusCode: 404,
    providerCode: 'not_found',
  });
  assert.deepEqual(parseTerminalNotice('⚠ UNAVAILABLE (code 503): upstream returned (NOT_FOUND (code 404): missing)', 1_000), {
    kind: 'unavailable',
    message: '⚠ UNAVAILABLE (code 503): upstream returned (NOT_FOUND (code 404): missing)',
    httpStatusCode: 503,
    providerCode: 'service_unavailable',
  });
  assert.deepEqual(parseTerminalNotice('⚠ UNAVAILABLE (code 503): quota limit reached. Resets in 1h.', 1_000), {
    kind: 'unavailable',
    message: '⚠ UNAVAILABLE (code 503): quota limit reached. Resets in 1h.',
    httpStatusCode: 503,
    providerCode: 'service_unavailable',
  });
  assert.deepEqual(parseTerminalNotice('⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h.', 1_000), {
    kind: 'quota',
    message: '⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h.',
    resetsAtMs: 1_000 + 3_600_000,
  });
  assert.equal(parseTerminalNotice('⚠ I got a UNAVAILABLE (code 503) error in curl.', 1_000), null);
  assert.equal(parseTerminalNotice('⚠️ Note: the API returned INTERNAL (code 500) so I skipped the deploy; everything else is done.', 1_000), null);
  assert.equal(parseTerminalNotice('⚠ Build failed with exit code 404.', 1_000), null);
});

const text = value => ({ kind: 'item.textDelta', key: { channel: 'assistant' }, channel: 'agentMessage', text: value });
const close = { kind: 'item.textClose', key: { channel: 'assistant' }, channel: 'agentMessage' };
const boundary = { kind: 'turn.boundary', status: 'completed', claimIfIdle: true };

test('a turn that ends on the quota notice fails as a rate limit with the reported reset', () => {
  const tracker = createQuotaLimitTracker({ now: () => 5_000 });
  tracker.processDeltas('t', [{ kind: 'turn.open' }, text(NOTICE.slice(0, 10))]);
  const out = tracker.processDeltas('t', [text(NOTICE.slice(10)), close, boundary]);
  assert.deepEqual(out.slice(0, 2), [text(NOTICE.slice(10)), close]);
  assert.deepEqual(out[2], {
    kind: 'provider.rateLimits',
    rateLimits: {
      providerId: 'antigravity-plus', status: 'blocked', kind: 'subscription-window',
      windows: [{ providerKey: 'antigravity-quota', label: 'Antigravity quota', status: 'blocked', resetsAtMs: 5_000 + RESET_MS }],
      reachedReason: NOTICE.trim(), overageStatus: null, overageReason: null,
    },
  });
  assert.deepEqual(out[3], {
    kind: 'provider.error', message: NOTICE.trim(),
    errorInfo: { category: 'rate-limit', providerCode: 'quota_reached', httpStatusCode: 429 },
  });
  assert.deepEqual(out[4], { ...boundary, status: 'failed', error: { message: NOTICE.trim() } });

  // The next normal turn clears the blocked snapshot so a later failure never reads a stale reset.
  const next = tracker.processDeltas('t', [{ kind: 'turn.open' }, text('done'), close, boundary]);
  assert.equal(next.at(-2).rateLimits.status, 'allowed');
  assert.deepEqual(next.at(-1), boundary);
  const after = [{ kind: 'turn.open' }, text('done'), close, boundary];
  assert.equal(tracker.processDeltas('t', after), after);
});

test('quota text followed by more work, interrupted turns and other threads stay untouched', () => {
  const tracker = createQuotaLimitTracker({ now: () => 0 });
  const followed = [
    text(NOTICE), close,
    { kind: 'item.open', key: { channel: 'tool' }, item: { type: 'commandExecution' } },
    boundary,
  ];
  assert.equal(tracker.processDeltas('a', followed), followed);
  tracker.processDeltas('b', [text(NOTICE), close]);
  const other = [boundary];
  assert.equal(tracker.processDeltas('c', other), other);
  const interrupted = [{ ...boundary, status: 'interrupted' }];
  assert.equal(tracker.processDeltas('b', interrupted), interrupted);
});

test('a tool call that arrives already closed after the notice leaves the turn alone', () => {
  const tracker = createQuotaLimitTracker({ now: () => 0 });
  const closedTool = {
    kind: 'item.close', key: { providerItemId: 'call-1' }, status: 'completed',
    item: { type: 'commandExecution' },
  };
  const followed = [{ kind: 'turn.open' }, text(NOTICE), close, closedTool, boundary];
  assert.equal(tracker.processDeltas('t', followed), followed);
  const plan = { kind: 'item.close', key: { channel: 'plan-steps' }, status: 'completed', item: { type: 'planSteps', steps: [] } };
  const planned = [{ kind: 'turn.open' }, text(NOTICE), close, plan, boundary];
  assert.equal(tracker.processDeltas('t', planned), planned);
});

test('the tracker holds no state for idle threads, ended sessions or discarded threads', () => {
  const tracker = createQuotaLimitTracker({ now: () => 0 });
  for (let index = 0; index < 50; index += 1) {
    tracker.processDeltas(`done-${index}`, [{ kind: 'turn.open' }, text('done'), close, boundary]);
  }
  assert.equal(tracker.trackedThreadCount(), 0);

  tracker.processDeltas('ended', [{ kind: 'turn.open' }, text('partial')]);
  assert.equal(tracker.trackedThreadCount(), 1);
  tracker.processDeltas('ended', [{ kind: 'session.ended' }]);
  assert.equal(tracker.trackedThreadCount(), 0);

  tracker.processDeltas('stopped', [text(NOTICE)]);
  tracker.onThreadStop('stopped');
  assert.equal(tracker.trackedThreadCount(), 0);
  assert.equal(tracker.processDeltas('stopped', [boundary])[0], boundary);

  // A blocked thread is remembered until its next normal turn, or until it is discarded.
  tracker.processDeltas('blocked', [{ kind: 'turn.open' }, text(NOTICE), close, boundary]);
  assert.equal(tracker.trackedThreadCount(), 1);
  tracker.onThreadStop('blocked');
  const unblocked = tracker.processDeltas('blocked', [{ kind: 'turn.open' }, text('done'), close, boundary]);
  assert.ok(unblocked.some(delta => delta.rateLimits?.status === 'allowed'));
  assert.equal(tracker.trackedThreadCount(), 0);
  tracker.processDeltas('discarded', [{ kind: 'turn.open' }, text(NOTICE), close, boundary]);
  tracker.forgetThread('discarded');
  assert.equal(tracker.trackedThreadCount(), 0);

  // Blocked thread memory is capped even when stopped threads are never discarded.
  for (let index = 0; index < 600; index += 1) {
    tracker.processDeltas(`quota-${index}`, [{ kind: 'turn.open' }, text(NOTICE), close, boundary]);
  }
  assert.equal(tracker.trackedThreadCount(), 512);
});

test('a turn that ends on a transient 5xx notice fails as internal without touching rateLimits', () => {
  const tracker = createQuotaLimitTracker({ now: () => 5_000 });
  const boundaryWithTurnId = { ...boundary, providerTurnId: 'turn-503' };
  tracker.processDeltas('t', [{ kind: 'turn.open' }, text(UNAVAILABLE_503.slice(0, 18))]);
  const out = tracker.processDeltas('t', [text(UNAVAILABLE_503.slice(18)), close, boundaryWithTurnId]);
  assert.deepEqual(out.slice(0, 2), [text(UNAVAILABLE_503.slice(18)), close], 'preserve preceding text deltas');
  assert.ok(!out.some(delta => delta.kind === 'provider.rateLimits'), 'do not emit rateLimits for 5xx outage');
  assert.deepEqual(out[2], {
    kind: 'provider.error',
    message: UNAVAILABLE_503.trim(),
    errorInfo: { category: 'internal', providerCode: 'service_unavailable', httpStatusCode: 503 },
    providerTurnId: 'turn-503',
  });
  assert.deepEqual(out[3], {
    ...boundaryWithTurnId,
    status: 'failed',
    error: { message: UNAVAILABLE_503.trim() },
  });
  assert.equal(tracker.trackedThreadCount(), 0, 'idle thread holds no state after 5xx turn');

  const closedOnly = tracker.processDeltas('t-500', [
    { kind: 'turn.open' },
    { ...close, text: '⚠ INTERNAL (code 500): Internal error.' },
    boundary,
  ]);
  assert.deepEqual(closedOnly.at(-2), {
    kind: 'provider.error',
    message: '⚠ INTERNAL (code 500): Internal error.',
    errorInfo: { category: 'internal', providerCode: 'server_error', httpStatusCode: 500 },
  });
  assert.equal(closedOnly.at(-1).status, 'failed');

  const followed = [
    { kind: 'turn.open' },
    text(UNAVAILABLE_503),
    close,
    { kind: 'item.open', key: { channel: 'tool' }, item: { type: 'commandExecution' } },
    boundary,
  ];
  assert.equal(tracker.processDeltas('t-followed', followed), followed, 'leave 5xx text followed by tool call untouched');

  tracker.processDeltas('t-interrupted', [{ kind: 'turn.open' }, text(UNAVAILABLE_503), close]);
  const interrupted = [{ ...boundary, status: 'interrupted' }];
  assert.equal(tracker.processDeltas('t-interrupted', interrupted), interrupted, 'leave interrupted turn untouched');

  tracker.processDeltas('t-mixed', [{ kind: 'turn.open' }, text(NOTICE), close, boundary]);
  assert.equal(tracker.trackedThreadCount(), 1, 'quota block remembers thread');
  const outageAfterQuota = tracker.processDeltas('t-mixed', [{ kind: 'turn.open' }, text(UNAVAILABLE_503), close, boundary]);
  assert.ok(!outageAfterQuota.some(delta => delta.kind === 'provider.rateLimits'), '5xx outage leaves blocked quota snapshot untouched');
  assert.deepEqual(outageAfterQuota.at(-2).errorInfo, {
    category: 'internal',
    providerCode: 'service_unavailable',
    httpStatusCode: 503,
  });
  assert.equal(tracker.trackedThreadCount(), 1, 'prior quota block stays remembered through 5xx outage');
  const recovered = tracker.processDeltas('t-mixed', [{ kind: 'turn.open' }, text('done'), close, boundary]);
  assert.equal(recovered.at(-2).rateLimits?.status, 'allowed', 'subsequent normal turn still publishes allowed snapshot');
  assert.equal(tracker.trackedThreadCount(), 0);
});

test('a turn that ends on a structured 4xx/501/executor notice fails without touching rateLimits or quota blocks', () => {
  const tracker = createQuotaLimitTracker({ now: () => 5_000 });
  const notFound = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n';
  const boundaryWithTurnId = { ...boundary, providerTurnId: 'turn-404' };
  tracker.processDeltas('t', [{ kind: 'turn.open' }, text(notFound.slice(0, 14))]);
  const out = tracker.processDeltas('t', [text(notFound.slice(14)), close, boundaryWithTurnId]);
  assert.deepEqual(out.slice(0, 2), [text(notFound.slice(14)), close]);
  assert.ok(!out.some(delta => delta.kind === 'provider.rateLimits'), 'must not emit rateLimits for 404');
  assert.deepEqual(out[2], {
    kind: 'provider.error',
    message: notFound.trim(),
    errorInfo: { category: 'bad-request', providerCode: 'not_found', httpStatusCode: 404 },
    providerTurnId: 'turn-404',
  });
  assert.deepEqual(out[3], {
    ...boundaryWithTurnId,
    status: 'failed',
    error: { message: notFound.trim() },
  });
  assert.equal(tracker.trackedThreadCount(), 0, 'idle thread holds no state after 404 turn');

  // 404 notice followed by tool work or on an interrupted boundary stays untouched.
  const followed = [
    { kind: 'turn.open' },
    text(notFound),
    close,
    { kind: 'item.open', key: { channel: 'tool' }, item: { type: 'commandExecution' } },
    boundary,
  ];
  assert.equal(tracker.processDeltas('t-followed', followed), followed);
  tracker.processDeltas('t-interrupted', [{ kind: 'turn.open' }, text(notFound), close]);
  const interrupted = [{ ...boundary, status: 'interrupted' }];
  assert.equal(tracker.processDeltas('t-interrupted', interrupted), interrupted);

  // Prior quota block stays remembered through a 404 notice and clears on the next normal turn.
  tracker.processDeltas('t-mixed', [{ kind: 'turn.open' }, text(NOTICE), close, boundary]);
  assert.equal(tracker.trackedThreadCount(), 1);
  const notFoundAfterQuota = tracker.processDeltas('t-mixed', [{ kind: 'turn.open' }, text(notFound), close, boundary]);
  assert.ok(!notFoundAfterQuota.some(delta => delta.kind === 'provider.rateLimits'));
  assert.deepEqual(notFoundAfterQuota.at(-2).errorInfo, {
    category: 'bad-request',
    providerCode: 'not_found',
    httpStatusCode: 404,
  });
  assert.equal(tracker.trackedThreadCount(), 1);
  const recovered = tracker.processDeltas('t-mixed', [{ kind: 'turn.open' }, text('done'), close, boundary]);
  assert.equal(recovered.at(-2).rateLimits?.status, 'allowed');
  assert.equal(tracker.trackedThreadCount(), 0);
});

test('item.textClose text supersedes streamed agentMessage chunks in both directions', () => {
  const tracker = createQuotaLimitTracker({ now: () => 5_000 });
  const close = { kind: 'item.textClose', key: { channel: 'assistant' }, channel: 'agentMessage' };
  const boundary = { kind: 'turn.boundary', status: 'completed', claimIfIdle: true };

  // Streamed quota notice superseded by normal assistant text on close must stay completed.
  const supersededNotice = [
    { kind: 'turn.open' },
    { kind: 'item.textDelta', key: { channel: 'assistant' }, channel: 'agentMessage', text: NOTICE },
    { ...close, text: 'Completed normally after retry.' },
    boundary,
  ];
  assert.equal(
    tracker.processDeltas('t-superseded', supersededNotice),
    supersededNotice,
    'final close text replacing a streamed quota notice must not fail the turn',
  );

  // Streamed normal chunk superseded by a quota notice on close must fail as rate-limit.
  const closedWithNotice = tracker.processDeltas('t-close-notice', [
    { kind: 'turn.open' },
    { kind: 'item.textDelta', key: { channel: 'assistant' }, channel: 'agentMessage', text: 'partial' },
    { ...close, text: NOTICE },
    boundary,
  ]);
  assert.equal(closedWithNotice.at(-1).status, 'failed');
  assert.equal(closedWithNotice.at(-2).errorInfo.category, 'rate-limit');
  assert.equal(closedWithNotice.at(-3).rateLimits.status, 'blocked');

  // Empty close text must not erase a streamed quota notice.
  const emptyCloseAfterNotice = tracker.processDeltas('t-empty-close', [
    { kind: 'turn.open' },
    { kind: 'item.textDelta', key: { channel: 'assistant' }, channel: 'agentMessage', text: NOTICE },
    { ...close, text: '' },
    boundary,
  ]);
  assert.equal(emptyCloseAfterNotice.at(-1).status, 'failed');
  assert.equal(emptyCloseAfterNotice.at(-2).errorInfo.category, 'rate-limit');
});

test('the host bridge fails agy quota turns and leaves quota prose alone', { skip: process.platform === 'win32' }, async t => {
  const { root, env } = setupFakeAgy(t, agentFixture);
  const sessionUuid = '9a6a33d2-0afa-4caa-9e67-30de71f632d5';
  await withHost({ ...env, FAKE_ACP_SESSION_ID: sessionUuid }, async ({ call, messages, waitFor }) => {
    const params = sessionParams(root);
    const started = await call('thread/start', params);
    const providerThreadId = started.result?.providerThreadId;
    assert.equal(providerThreadId, sessionUuid, JSON.stringify(started));

    async function runTurn(clientRequestId, prompt) {
      const from = messages.length;
      const turn = await call('turn/start', { ...params, providerThreadId, clientRequestId, input: [{ type: 'text', text: prompt }] });
      assert.ok(turn.result, JSON.stringify(turn));
      await waitFor(message => messages.indexOf(message) >= from && message.params?.deltas?.some(delta => delta.kind === 'turn.boundary'));
      return messages.slice(from).flatMap(message => message.params?.deltas ?? []);
    }

    // Write an auto-compaction CHECKPOINT on the same turn as the quota notice to verify
    // synthetic compaction items do not clear the buffered quota notice.
    const transcriptDir = join(root, 'home', '.gemini', 'antigravity-cli', 'brain', sessionUuid, '.system_generated', 'logs');
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(join(transcriptDir, 'transcript.jsonl'), '{"step_index":2,"type":"CHECKPOINT","status":"DONE"}\n');

    const before = Date.now();
    const failed = await runTurn('creq_23456789ab', 'quota-limit-test');
    assert.ok(failed.some(delta => delta.kind === 'context.compacted'), JSON.stringify(failed));
    assert.deepEqual(failed.slice(-3).map(delta => delta.kind), ['provider.rateLimits', 'provider.error', 'turn.boundary']);
    const [rateLimits, error, end] = failed.slice(-3);
    assert.equal(rateLimits.rateLimits.status, 'blocked');
    const resetsAtMs = rateLimits.rateLimits.windows[0].resetsAtMs;
    assert.ok(resetsAtMs >= before + RESET_MS && resetsAtMs <= Date.now() + RESET_MS, String(resetsAtMs));
    assert.equal(error.errorInfo.category, 'rate-limit');
    assert.equal(end.status, 'failed');

    const prose = await runTurn('creq_3456789abc', 'quota-prose-test');
    assert.ok(!prose.some(delta => delta.kind === 'provider.error'), JSON.stringify(prose));
    assert.equal(prose.at(-1).kind, 'turn.boundary');
    assert.equal(prose.at(-1).status, 'completed');
    assert.equal(prose.at(-2).rateLimits?.status, 'allowed');
  });
});

test('the host bridge fails transient 503 and structured 4xx/executor notices and leaves prose alone', { skip: process.platform === 'win32' }, async t => {
  const { root, env } = setupFakeAgy(t, agentFixture);
  const sessionUuid = '4b2f0b5b-7c9c-49e6-9127-79e5e51d7a22';
  await withHost({ ...env, FAKE_ACP_SESSION_ID: sessionUuid }, async ({ call, messages, waitFor }) => {
    const params = sessionParams(root);
    const started = await call('thread/start', params);
    const providerThreadId = started.result?.providerThreadId;
    assert.equal(providerThreadId, sessionUuid, JSON.stringify(started));

    async function runTurn(clientRequestId, prompt) {
      const from = messages.length;
      const turn = await call('turn/start', { ...params, providerThreadId, clientRequestId, input: [{ type: 'text', text: prompt }] });
      assert.ok(turn.result, JSON.stringify(turn));
      await waitFor(message => messages.indexOf(message) >= from && message.params?.deltas?.some(delta => delta.kind === 'turn.boundary'));
      return messages.slice(from).flatMap(message => message.params?.deltas ?? []);
    }

    const transcriptDir = join(root, 'home', '.gemini', 'antigravity-cli', 'brain', sessionUuid, '.system_generated', 'logs');
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(join(transcriptDir, 'transcript.jsonl'), '{"step_index":2,"type":"CHECKPOINT","status":"DONE"}\n');

    const failed = await runTurn('creq_456789abcd', 'unavailable-503-test');
    assert.ok(failed.some(delta => delta.kind === 'context.compacted'), JSON.stringify(failed));
    assert.ok(!failed.some(delta => delta.kind === 'provider.rateLimits'), JSON.stringify(failed));
    assert.deepEqual(failed.slice(-2).map(delta => delta.kind), ['provider.error', 'turn.boundary']);
    const [error, end] = failed.slice(-2);
    assert.deepEqual(error.errorInfo, {
      category: 'internal',
      providerCode: 'service_unavailable',
      httpStatusCode: 503,
    });
    assert.equal(error.message, UNAVAILABLE_503.trim());
    assert.equal(end.status, 'failed');
    assert.equal(end.error?.message, UNAVAILABLE_503.trim());

    const prose = await runTurn('creq_56789abcde', 'unavailable-prose-test');
    assert.ok(!prose.some(delta => delta.kind === 'provider.error'), JSON.stringify(prose));
    assert.equal(prose.at(-1).kind, 'turn.boundary');
    assert.equal(prose.at(-1).status, 'completed');

    const exitCodeProse = await runTurn('creq_56789abcdf', 'exit-code-404-prose-test');
    assert.ok(!exitCodeProse.some(delta => delta.kind === 'provider.error'), JSON.stringify(exitCodeProse));
    assert.equal(exitCodeProse.at(-1).kind, 'turn.boundary');
    assert.equal(exitCodeProse.at(-1).status, 'completed');

    for (const [clientRequestId, prompt, expectedMessage, expectedErrorInfo] of [
      [
        'creq_6789abcdef',
        'non-retryable-400-test',
        '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
        { category: 'bad-request', providerCode: 'invalid_argument', httpStatusCode: 400 },
      ],
      [
        'creq_789abcdefg',
        'not-found-404-test',
        '⚠ NOT_FOUND (code 404): Requested entity was not found.',
        { category: 'bad-request', providerCode: 'not_found', httpStatusCode: 404 },
      ],
      [
        'creq_89abcdefgh',
        'unauthorized-401-test',
        '⚠ UNAUTHENTICATED (code 401): Invalid credentials.',
        { category: 'unauthorized', providerCode: 'unauthenticated', httpStatusCode: 401 },
      ],
      [
        'creq_9abcdefghi',
        'executor-init-error-test',
        '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found',
        { category: 'bad-request', providerCode: 'executor_init_failed', httpStatusCode: null },
      ],
    ]) {
      const apiErr = await runTurn(clientRequestId, prompt);
      assert.ok(!apiErr.some(delta => delta.kind === 'provider.rateLimits'), `${prompt}: must not emit rateLimits`);
      assert.deepEqual(apiErr.slice(-2).map(delta => delta.kind), ['provider.error', 'turn.boundary'], prompt);
      const [errDelta, errEnd] = apiErr.slice(-2);
      assert.deepEqual(errDelta.errorInfo, expectedErrorInfo, prompt);
      assert.equal(errDelta.message, expectedMessage, prompt);
      assert.equal(errEnd.status, 'failed', prompt);
      assert.equal(errEnd.error?.message, expectedMessage, prompt);
    }
  });
});
