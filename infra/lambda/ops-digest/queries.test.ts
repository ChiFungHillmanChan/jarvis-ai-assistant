import test from 'node:test';
import assert from 'node:assert/strict';
import * as queries from './queries.ts';

const { QUERIES, ...named } = queries;

test('every named query is run once, under its own name', () => {
  assert.equal(QUERIES.length, 15);
  assert.equal(new Set(QUERIES.map(q => q.name)).size, QUERIES.length);
  assert.deepEqual(QUERIES.map(q => q.query).sort(), Object.values(named).sort());
});

test('each query reads the log groups its lines are written to', () => {
  const groups = Object.fromEntries(QUERIES.map(q => [q.name, q.groups]));
  assert.deepEqual(groups, {
    requestsByStatus: ['proxy'], refusalsByCode: ['proxy'], usageByWorkload: ['proxy'], accountsServed: ['proxy'], billedTotal: ['proxy'],
    topAccountsByBilled: ['proxy'], fallbacks: ['proxy'], edgeRejections: ['proxy'], latencyOk: ['proxy'],
    // An automatic trial is written by whichever of the two functions the account reaches first.
    trialsCreated: ['me', 'proxy'], trialsRefused: ['me', 'proxy'],
    accountsSeen: ['me'], meFailed: ['me'],
    billingFailed: ['billing'], webhookInvalidSignatures: ['billing'],
  });
});

test('a query only ever returns counts, sums and grouping keys: never a log line', () => {
  for (const { name, query } of QUERIES) {
    assert.match(query, /^filter [^|]+ \| stats /, name);
    assert.doesNotMatch(query, /@message|\bfields\b|\bdisplay\b|\bparse\b/, name);
  }
});

test('the only thing a query groups by that identifies an account is its userHash, and only for the five highest billed', () => {
  const perAccount = QUERIES.filter(q => /\bby\b.*userHash/.test(q.query));
  assert.deepEqual(perAccount.map(q => q.name), ['topAccountsByBilled']);
  assert.match(perAccount[0].query, /\| sort billed desc \| limit 5$/);
  for (const { name, query } of QUERIES) assert.doesNotMatch(query, /requestId|appVersion|modelId|hkDay/, name);
});

test('the queries match the log lines of the contract', () => {
  assert.equal(named.REQUESTS_BY_STATUS, 'filter event = "converse" | stats count(*) as n by status');
  assert.equal(named.REFUSALS_BY_CODE, 'filter event = "converse" and status = "denied" | stats count(*) as n by code, detail | sort n desc');
  assert.equal(named.USAGE_BY_WORKLOAD, 'filter event = "converse" | stats count(*) as requests, sum(billedMicros) as billed by workload | sort requests desc');
  assert.equal(named.ACCOUNTS_SERVED, 'filter event = "converse" and status = "ok" | stats count_distinct(userHash) as n');
  assert.equal(named.BILLED_TOTAL, 'filter event = "converse" | stats sum(billedMicros) as billed');
  assert.equal(named.TOP_ACCOUNTS_BY_BILLED, 'filter event = "converse" and billedMicros > 0 | stats sum(billedMicros) as billed by userHash | sort billed desc | limit 5');
  assert.equal(named.FALLBACKS, 'filter event = "converse" and ispresent(fallbackFrom) | stats count(*) as n by fallbackFrom, fallbackReason | sort n desc');
  assert.equal(named.EDGE_REJECTIONS, 'filter event = "edge" | stats count(*) as n by code | sort n desc');
  assert.equal(named.LATENCY_OK, 'filter event = "converse" and status = "ok" | stats pct(latencyMs, 50) as p50, pct(latencyMs, 95) as p95');
  assert.equal(named.TRIALS_CREATED, 'filter event = "auto_trial_created" | stats count(*) as n');
  assert.equal(named.TRIALS_REFUSED, 'filter event = "auto_trial_refused" | stats count(*) as n by reason | sort n desc');
  assert.equal(named.ACCOUNTS_SEEN, 'filter event = "me" | stats count_distinct(userHash) as n');
  assert.equal(named.ME_FAILED, 'filter event = "me_failed" | stats count(*) as n by code | sort n desc');
  assert.equal(named.BILLING_FAILED, 'filter event = "billing_failed" | stats count(*) as n by fn, code | sort n desc');
  assert.equal(named.WEBHOOK_INVALID_SIGNATURES, 'filter event = "webhook_invalid_signature" | stats count(*) as n');
});
