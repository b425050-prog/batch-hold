import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startMcp } from '../src/mcp.mjs';
import { openStore } from '../src/store.mjs';

const connectorKey = 'fixture-connector-key';
const operatorKey = 'fixture-operator-key-for-approval-testing';

test('a connector credential cannot authorize or commit a hold on its own', async t => {
  const store = openStore(':memory:');
  const server = await startMcp({ port: 0, key: connectorKey, operatorKey, store });
  const base = 'http://127.0.0.1:' + server.address().port;
  const client = new Client({ name: 'batch-hold-approval-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + connectorKey } },
  });
  t.after(async () => {
    await client.close();
    await new Promise(resolve => server.close(resolve));
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.some(tool => tool.name.includes('authorize')), false);
  for (const source of ['floor_scan', 'station_archive']) {
    await client.callTool({ name: 'lookup_evidence', arguments: { caseId: 'archived-y', source } });
  }
  const plan = store.prepareHold('archived-y');
  const call = { caseId: plan.caseId, planId: plan.planId, kitIds: plan.holdIds };
  const approve = (key, origin = base) => fetch(base + '/operator/authorize', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...call, evidenceVersion: plan.evidenceVersion, queueVersion: plan.queueVersion }),
  });
  const attempt = ticket => client.callTool({ name: 'commit_hold', arguments: { ...call, ticket } });
  const assertReady = () => assert.ok(store.status(call.caseId).queue.every(row => row.status === 'READY'));

  assert.equal((await approve(connectorKey)).status, 401);
  assert.equal((await approve(operatorKey, 'https://example.test')).status, 403);
  assert.equal((await attempt(undefined)).isError, true);
  const rejected = await attempt('b'.repeat(32));
  assert.equal(JSON.parse(rejected.content[0].text).status, 'authorization_required');
  assertReady();

  const response = await approve(operatorKey);
  assert.equal(response.status, 200);
  const { ticket } = await response.json();
  const read = await (await fetch(base + '/state?case=' + call.caseId)).text();
  assert.ok(!read.includes(ticket));
  assert.equal((await attempt('c'.repeat(32))).isError, true);
  assertReady();
  const committed = await attempt(ticket);
  assert.deepEqual(committed.structuredContent.newlyHeld, plan.holdIds);
  const replay = await attempt(ticket);
  assert.equal(replay.structuredContent.replayed, true);
  assert.deepEqual(replay.structuredContent.heldQueue, plan.holdIds);
  assert.equal((await approve(operatorKey)).status, 409);
});

test('a concurrent queue modification invalidates the reviewed version', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'batch-hold-approval-'));
  const file = path.join(directory, 'case.sqlite');
  const store = openStore(file);
  const secondWriter = new DatabaseSync(file);
  try {
    store.readEvidence('archived-y', 'floor_scan');
    store.readEvidence('archived-y', 'station_archive');
    const plan = store.prepareHold('archived-y');
    const args = { ...plan, kitIds: plan.holdIds };
    const { ticket } = store.authorizeHold(args);
    const change = secondWriter.prepare("UPDATE shipments SET status = ? WHERE scenario = 'archived-y' AND kit = 'K01'");
    change.run('HELD');
    change.run('READY');
    assert.equal(store.authorizeHold(args).status, 'plan_mismatch');
    assert.equal(store.commitHold(plan.caseId, plan.planId, plan.holdIds, ticket).status, 'approval_stale');
    assert.ok(store.status(plan.caseId).queue.every(row => row.status === 'READY'));
    const refreshed = store.prepareHold(plan.caseId);
    const fresh = store.authorizeHold({ ...refreshed, kitIds: refreshed.holdIds });
    assert.deepEqual(store.commitHold(plan.caseId, plan.planId, plan.holdIds, fresh.ticket).newlyHeld, plan.holdIds);
  } finally {
    secondWriter.close();
    store.close();
    for (const name of ['case.sqlite', 'case.sqlite-shm', 'case.sqlite-wal']) rmSync(path.join(directory, name), { force: true });
    rmdirSync(directory);
  }
});
