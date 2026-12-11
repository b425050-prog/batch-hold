import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agentName, clientFor, prompt } from '../src/trueforge.mjs';
import { approvalPrompt } from '../public/prompts.mjs';

const ui = 'http://127.0.0.1:' + (process.env.BATCH_HOLD_UI_PORT || 8790);
const mcp = 'http://127.0.0.1:' + (process.env.BATCH_HOLD_MCP_PORT || 8792);
const tf = clientFor(ui);
const scenario = process.argv[2] || 'archived-y';
const decision = process.argv[3] || 'allow';
assert.ok(['allow', 'deny', 'pause'].includes(decision), 'Use allow, deny or pause.');

async function getQueue() {
  const response = await fetch(mcp + '/state?case=' + encodeURIComponent(scenario));
  assert.ok(response.ok, 'The synthetic queue must be readable.');
  return await response.json();
}

const held = data => data.queue.filter(row => row.status === 'HELD').map(row => row.kitId);
assert.deepEqual(held(await getQueue()), [], 'Reset the scenario before running the integration check.');
const session = (await tf.sessions.create({ agent: { name: agentName } })).data;
const calls = new Map();

async function startTurn(content) {
  return (await tf.sessions.createTurn(session.id, { input: [{ type: 'user.message', content }] })).data;
}

async function waitForTurn(turn, onApproval) {
  const seen = new Set();
  let decided = false;
  for (let i = 0; i < 135; i++) {
    for await (const entry of await tf.sessions.listTurnEvents(session.id, turn.id)) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      if (entry.type === 'model.message') {
        for (const call of entry.toolCalls || []) {
          calls.set(call.id, call);
          console.log(call.function?.name || call.name || 'tool call');
        }
      }
      if (!decided && entry.type === 'tool.approval_required') {
        assert.ok(onApproval, 'The investigation must stop before requesting a write.');
        await onApproval(entry);
        decided = true;
        if (decision === 'pause') return null;
      }
    }
    const { state } = (await tf.sessions.getTurn(session.id, turn.id)).data;
    if (state.status === 'done' && !state.requiredActions?.length) {
      if (onApproval) assert.equal(decided, true, 'The committed tool must reach the native approval gate.');
      assert.ok(!state.result?.error, 'TrueForge reported an error.');
      return state.output;
    }
    assert.ok(!['failed', 'cancelled', 'canceled'].includes(state.status), 'TrueForge stopped before the check finished.');
    await delay(1000);
  }
  throw new Error('The TrueForge turn did not finish in the integration check window.');
}

const start = performance.now();
const investigation = await startTurn(prompt(scenario));
await waitForTurn(investigation);
const before = await getQueue();
const plan = before.approval;
const fallback = scenario === 'expanded' ? 'audit_ledger' : 'station_archive';
assert.equal(before.evidence.find(item => item.source === 'floor_scan')?.status, 'unreadable');
assert.equal(before.evidence.find(item => item.source === fallback)?.status, 'verified');
assert.equal(plan.status, 'ready_for_human_approval');
assert.deepEqual(held(before), []);
console.log('Investigated and prepared in ' + Math.round((performance.now() - start) / 1000) + ' s. Zero kits held.');
console.log('Plan kits ' + plan.holdIds.join(', '));

const keyPath = path.join(process.env.BATCH_HOLD_DATA_DIR || '.batch-hold', 'operator-key');
const operatorKey = (await readFile(keyPath, 'utf8')).trim();
const grant = await fetch(mcp + '/operator/authorize', {
  method: 'POST', headers: { Authorization: 'Bearer ' + operatorKey, 'Content-Type': 'application/json' },
  body: JSON.stringify({ caseId: scenario, planId: plan.planId, kitIds: plan.holdIds,
    evidenceVersion: plan.evidenceVersion, queueVersion: plan.queueVersion }),
});
assert.equal(grant.status, 200, 'The isolated operator should be able to authorize the current plan.');
const { ticket } = await grant.json();
const approvalStart = performance.now();
const commit = await startTurn(approvalPrompt(plan, ticket));
let resumeTime;
const output = await waitForTurn(commit, async event => {
  assert.deepEqual(held(await getQueue()), [], 'The mock queue must stay untouched at the native approval gate.');
  assert.equal(event.toolCalls.length, 1);
  const call = calls.get(event.toolCalls[0].id);
  assert.ok(call?.function?.name?.endsWith('commit_hold'), 'The native gate must show the exact commit tool.');
  const args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments) : call.function.arguments;
  assert.ok(args?.ticket === ticket, 'The tool call must present the exact operator ticket.');
  assert.deepEqual({ caseId: args.caseId, planId: args.planId, kitIds: args.kitIds },
    { caseId: scenario, planId: plan.planId, kitIds: plan.holdIds });
  console.log('Native approval paused in ' + Math.round((performance.now() - approvalStart) / 1000) + ' s. Zero kits held.');
  if (decision === 'pause') return;
  await tf.sessions.createTurnEvents(session.id, commit.id, { events: [{
    type: 'user.tool_approval', threadId: event.threadId, toolCallId: event.toolCalls[0].id,
    approval: decision === 'allow' ? { status: 'allow' } : { status: 'deny', reason: 'Synthetic verification' },
  }] });
  resumeTime = performance.now();
});
if (decision !== 'pause') {
  const queue = await getQueue();
  assert.deepEqual(held(queue), decision === 'allow' ? plan.holdIds : []);
  if (decision === 'allow') {
    const counts = held(queue).length + ' held and ' + (queue.queue.length - held(queue).length) + ' ready';
    assert.ok(JSON.stringify(output).includes(counts), 'Final report must use verified queue counts.');
  }
  console.log('After ' + decision + ' ' + held(queue).length + ' held. Resume took ' + Math.round((performance.now() - resumeTime) / 1000) + ' s.');
}
console.log('Session ' + session.id);
console.log('Turn ' + commit.id);
