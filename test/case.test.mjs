import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.mjs';
import { caseRecords, enumerateHistories, investigate, investigateRecords, readSupplierAlert, verifyLot } from '../src/case.mjs';

const grant = (store, plan) => store.authorizeHold({ ...plan, kitIds: plan.holdIds });

test('unreadable scan recovers from archive and limits the hold to four', () => {
  const store = openStore(':memory:');
  try {
    const start = store.readCase('archived-y');
    assert.deepEqual(start.scope.counts, { confirmed: 2, possible: 4, cleared: 6 });
    assert.equal(start.nextChecks[0].source, 'floor_scan');
    assert.equal(store.prepareHold('archived-y').status, 'evidence_pending');
    const unreadable = store.readEvidence('archived-y', 'floor_scan');
    assert.equal(unreadable.lookup.status, 'unreadable');
    assert.equal(unreadable.nextChecks[0].source, 'station_archive');
    const recovered = store.readEvidence('archived-y', 'station_archive');
    assert.equal(recovered.lookup.tray, 'Y');
    const plan = store.prepareHold('archived-y');
    assert.deepEqual(plan.holdIds, ['K01', 'K02', 'K05', 'K06']);
    assert.deepEqual(plan.counts, { confirmed: 4, possible: 0, cleared: 8 });
    assert.equal(store.status('archived-y').queue.every(row => row.status === 'READY'), true);
    assert.equal(store.commitHold('archived-y', plan.planId, ['K01']).status, 'plan_mismatch');
    assert.equal(store.commitHold('archived-y', 'stale', plan.holdIds).status, 'plan_mismatch');
    assert.equal(store.commitHold('archived-y', plan.planId, plan.holdIds).status, 'authorization_required');
    const { ticket } = grant(store, plan);
    const receipt = store.commitHold('archived-y', plan.planId, plan.holdIds, ticket);
    assert.deepEqual(receipt.newlyHeld, plan.holdIds);
    assert.match(receipt.operatorReport, /4 held and 8 ready/);
    assert.match(receipt.operatorReport, /PACK-042-1410/);
    assert.equal(store.commitHold('archived-y', plan.planId, plan.holdIds, ticket).replayed, true);
    assert.equal(store.commitHold('archived-y', plan.planId, plan.holdIds, 'a'.repeat(32)).status, 'authorization_required');
    assert.equal(store.readCase('archived-y').verifiedLinkFromEarlierRun.tray, 'Y');
    assert.equal(store.readCase('archived-y').nextChecks.length, 0);
  } finally {
    store.close();
  }
});

test('changing the archived tray changes the exact hold list', () => {
  const store = openStore(':memory:');
  try {
    store.readEvidence('archived-x', 'floor_scan');
    store.readEvidence('archived-x', 'station_archive');
    const plan = store.prepareHold('archived-x');
    assert.deepEqual(plan.holdIds, ['K01', 'K02', 'K03', 'K04']);
    assert.equal(store.status('archived-x').queue.every(row => row.status === 'READY'), true);
    const { ticket } = grant(store, plan);
    store.reset('archived-x');
    store.readEvidence('archived-x', 'floor_scan');
    store.readEvidence('archived-x', 'station_archive');
    assert.equal(store.commitHold('archived-x', plan.planId, plan.holdIds, ticket).status, 'plan_mismatch');
    assert.equal(store.status('archived-x').queue.every(row => row.status === 'READY'), true);
  } finally {
    store.close();
  }
});

test('missing and contradictory evidence retain every possibly affected kit', () => {
  const store = openStore(':memory:');
  try {
    for (const caseId of ['no-evidence', 'conflicting']) {
      store.readEvidence(caseId, 'floor_scan');
      store.readEvidence(caseId, 'station_archive');
      const plan = store.prepareHold(caseId);
      assert.equal(plan.status, 'ready_for_human_approval');
      assert.deepEqual(plan.holdIds, ['K01', 'K02', 'K03', 'K04', 'K05', 'K06']);
      assert.equal(plan.conflict, caseId === 'conflicting');
      assert.equal(store.status(caseId).memory, null);
      assert.equal(store.status(caseId).queue.every(row => row.status === 'READY'), true);
    }
  } finally {
    store.close();
  }
});

test('discover sources and rerank from the three-tray ledger', () => {
  const store = openStore(':memory:');
  try {
    assert.match(readSupplierAlert('expanded').message, /batch B-17/);
    assert.equal(verifyLot('expanded', 'B-17'), true);
    assert.equal(verifyLot('expanded', 'B18'), false);
    const start = store.readCase('expanded');
    assert.equal(start.scope.historyCount, 3);
    assert.deepEqual(start.scope.counts, { confirmed: 2, possible: 6, cleared: 4 });
    assert.deepEqual(start.nextChecks.map(check => check.source), ['floor_scan', 'audit_ledger', 'shipment_count']);
    assert.equal(start.nextChecks[0].resolves, 6);
    assert.equal(start.nextChecks[2].score, 0);
    const failed = store.readEvidence('expanded', 'floor_scan');
    assert.equal(failed.nextChecks[0].source, 'audit_ledger');
    const verified = store.readEvidence('expanded', 'audit_ledger');
    assert.equal(verified.scope.historyCount, 1);
    assert.deepEqual(verified.scope.holdIds, ['K01', 'K02', 'K07', 'K08']);
  } finally {
    store.close();
  }
});

test('rank equal-value scans by estimated effort, latency and reliability', () => {
  const checks = investigate('archived-y').checks;
  assert.equal(checks[0].source, 'floor_scan');
  assert.equal(checks[1].source, 'station_archive');
  assert.equal(checks[0].resolves, checks[1].resolves);
  assert.equal(checks[0].score.toFixed(2), '2.55');
  assert.equal(checks[1].score.toFixed(2), '1.73');
});

test('reuse a verified trace for a later case on the same lineage only', () => {
  const store = openStore(':memory:');
  try {
    store.readEvidence('archived-y', 'floor_scan');
    store.readEvidence('archived-y', 'station_archive');
    const followUp = store.readCase('follow-up-y');
    assert.equal(followUp.verifiedLinkFromEarlierRun.ref, 'PACK-042-1410');
    assert.equal(followUp.nextChecks.length, 0);
    assert.deepEqual(followUp.scope.holdIds, ['K01', 'K02', 'K05', 'K06']);
    assert.equal(store.readCase('archived-x').verifiedLinkFromEarlierRun, null);
    assert.equal(store.status('follow-up-y').queue.every(row => row.status === 'READY'), true);
  } finally {
    store.close();
  }
});

test('classifies exactly at 128 histories and conservatively beyond it', () => {
  const records = caseRecords('archived-y');
  const trays = {};
  const lotCounts = {};
  const allowedLots = {};
  const manifest = [{ kitId: 'DIRECT' }, { kitId: 'CLEAR' }];
  for (let pair = 0; pair < 8; pair++) {
    const lots = [String(pair) + 'A', String(pair) + 'B'];
    for (const lot of lots) {
      trays[lot] = [lot];
      allowedLots[lot] = lots;
      lotCounts[lot] = 1;
      manifest.push({ kitId: lot });
    }
  }
  const assembly = { ...records.assembly, suspectLot: '0A', directSuspect: ['DIRECT'], directClear: ['CLEAR'], trays, lotCounts, allowedLots };
  const overflow = investigateRecords('overflow', { ...records, assembly, manifest }).plan;
  assert.equal(overflow.historyStatus, 'limit_exceeded');
  assert.equal(overflow.historyCount, null);
  assert.deepEqual(overflow.cleared, ['CLEAR']);
  assert.equal(overflow.possible.length, 16);
  assert.equal(enumerateHistories(assembly).histories.length, 128);
  const fact = { status: 'verified', ref: 'LIMIT-TEST', run: assembly.run, tray: '7A', lot: '7A' };
  const exact = investigateRecords('overflow', { ...records, assembly, manifest }, [fact]).plan;
  assert.equal(exact.historyStatus, 'exact');
  assert.equal(exact.historyCount, 128);
  assert.deepEqual(exact.possible, ['0A', '0B']);
});

test('impossible evidence and impossible ledger are inconsistent without clearing any tray kit', () => {
  const records = caseRecords('archived-y');
  const conflicting = ['X', 'Y'].map(tray => ({ source: tray, status: 'verified', ref: tray, run: 'RUN-42', lot: 'B17', tray }));
  const impossible = { ...records, assembly: { ...records.assembly, allowedLots: { X: ['B17'], Y: ['B17'] } } };
  for (const plan of [investigate('archived-y', conflicting).plan, investigateRecords('impossible', impossible).plan]) {
    assert.equal(plan.historyStatus, 'inconsistent');
    assert.equal(plan.historyCount, 0);
    assert.deepEqual(plan.holdIds, ['K01', 'K02', 'K03', 'K04', 'K05', 'K06']);
  }
});

test('authorization expires and becomes stale when recorded evidence changes', () => {
  let clock = 1_000_000;
  const store = openStore(':memory:', { now: () => clock });
  try {
    store.readEvidence('archived-y', 'floor_scan');
    store.readEvidence('archived-y', 'station_archive');
    const plan = store.prepareHold('archived-y');
    assert.equal(store.authorizeHold({ ...plan, kitIds: ['K01', 'K01'] }).status, 'plan_mismatch');
    const expired = grant(store, plan);
    clock = expired.expiresAt;
    assert.equal(store.commitHold('archived-y', plan.planId, plan.holdIds, expired.ticket).status, 'authorization_required');
    const fresh = grant(store, plan);
    assert.notEqual(fresh.ticket, expired.ticket);
    store.readEvidence('archived-y', 'shipment_count');
    assert.notEqual(store.prepareHold('archived-y').evidenceVersion, plan.evidenceVersion);
    assert.equal(store.commitHold('archived-y', plan.planId, plan.holdIds, fresh.ticket).status, 'plan_mismatch');
    assert.equal(store.status('archived-y').queue.every(row => row.status === 'READY'), true);
  } finally {
    store.close();
  }
});
