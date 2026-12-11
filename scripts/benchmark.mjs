import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { openStore } from '../src/store.mjs';

const seed = 1729;
let state = seed;
function choose(n) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return Math.floor(state / 2 ** 32 * n);
}

function fixture(index) {
  const id = 'BENCH-' + String(index).padStart(2, '0');
  const kind = index <= 20 ? 'fallback' : index <= 28 ? 'primary' : index <= 34 ? 'missing' : index <= 38 ? 'inconsistent' : 'overflow';
  const trayCount = kind === 'overflow' ? 10 + (index % 2) * 2 : (kind === 'inconsistent' ? 3 : 2) + choose(4);
  const suspectLot = 'B17';
  const suspectCount = kind === 'overflow' ? trayCount / 2 : 1;
  const trays = {};
  const directSuspect = ['DIRECT-HOLD'];
  const directClear = ['DIRECT-CLEAR-A', 'DIRECT-CLEAR-B'];
  for (let i = 0; i < trayCount; i++) {
    const tray = 'T' + String(i + 1).padStart(2, '0');
    trays[tray] = Array.from({ length: 1 + choose(4) }, (_, k) => tray + '-' + (k + 1));
  }
  const names = Object.keys(trays);
  const ruledOut = kind === 'inconsistent' ? names.at(-1) : undefined;
  const draw = names.filter(tray => tray !== ruledOut);
  const truth = new Set([...directSuspect]);
  const sampled = Array.from({ length: suspectCount }, () => draw.splice(choose(draw.length), 1)[0]);
  for (const tray of sampled) for (const id of trays[tray]) truth.add(id);
  const assembly = { run: id, reference: id + '-LEDGER', suspectLot, directSuspect, directClear, trays,
    lotCounts: { B17: suspectCount, B18: trayCount - suspectCount },
    ...(ruledOut ? { allowedLots: { [ruledOut]: ['B18'] } } : {}),
  };
  const verified = (ref, tray) => ({ status: 'verified', ref, run: id, lot: suspectLot, tray });
  const fallback = index % 2 ? 'station_archive' : 'audit_ledger';
  const evidence = kind === 'overflow' ? {} : {
    floor_scan: kind === 'primary' ? verified(id + '-FLOOR', sampled[0]) : { status: 'unreadable', ref: id + '-FLOOR' },
    [fallback]: kind === 'missing' ? { status: 'missing', ref: id + '-ALT' } : kind === 'inconsistent' ?
      index % 2 ? verified(id + '-ALT', ruledOut) : { status: 'conflicting', ref: id + '-ALT', run: id } :
      verified(id + '-ALT', sampled[0]),
  };
  const manifest = [...directSuspect, ...directClear, ...Object.values(trays).flat()]
    .map(kitId => ({ kitId, shipment: id + '-' + kitId }));
  return { id, kind, truth, fallback, records: { config: { lineage: id }, alert: { reference: id + '-ALERT' }, assembly, evidence, manifest } };
}

const fixtures = Array.from({ length: 40 }, (_, i) => fixture(i + 1));
const store = openStore(':memory:', { records: Object.fromEntries(fixtures.map(row => [row.id, row.records])) });
const rows = [];
try {
  for (const { id, kind, truth, fallback, records } of fixtures) {
    const start = performance.now();
    const initial = store.readCase(id).scope;
    let plan = store.prepareHold(id);
    const observations = [];
    while (plan.status === 'evidence_pending') {
      const { source } = plan.nextCheck;
      const { lookup } = store.readEvidence(id, source);
      observations.push(lookup);
      plan = store.prepareHold(id);
    }
    const investigationMs = performance.now() - start;
    const incorrectClears = plan.cleared.filter(kit => truth.has(kit)).length;
    const exact = kind === 'fallback' || kind === 'primary';
    const classified = exact ? records.manifest.length : 0;
    const correct = exact ? plan.confirmed.filter(kit => truth.has(kit)).length + plan.cleared.filter(kit => !truth.has(kit)).length : 0;
    const recovery = kind === 'fallback' ? observations[0]?.status === 'unreadable' &&
      observations.some(item => item.source === fallback && item.status === 'verified') && correct === classified : null;
    const unnecessaryHoldsAvoided = exact ? initial.holdIds.filter(kit => !truth.has(kit) && !plan.holdIds.includes(kit)).length : 0;
    assert.equal(incorrectClears, 0, id + ' incorrectly cleared a defective kit');
    assert.equal(correct, classified, id + ' classification error');
    if (kind === 'fallback') assert.equal(recovery, true, id + ' failed its available recovery');
    if (kind === 'inconsistent' || kind === 'overflow') {
      assert.equal(plan.historyStatus, kind === 'inconsistent' ? 'inconsistent' : 'limit_exceeded');
      assert.deepEqual(plan.cleared, records.assembly.directClear);
    }

    const before = store.status(id).queue;
    assert.equal(store.commitHold(id, plan.planId, plan.holdIds, 'a'.repeat(32)).status, 'authorization_required');
    const rejected = store.status(id).queue;
    const unauthorizedWrites = rejected.filter((row, i) => row.status !== before[i].status).length;
    const { ticket } = store.authorizeHold({ ...plan, kitIds: plan.holdIds });
    const receipt = store.commitHold(id, plan.planId, plan.holdIds, ticket);
    assert.deepEqual(receipt.newlyHeld, plan.holdIds);
    const written = store.status(id).queue;
    assert.equal(store.commitHold(id, plan.planId, plan.holdIds, ticket).replayed, true);
    const repeated = store.status(id).queue;
    const duplicateWrites = repeated.filter((row, i) => row.status !== written[i].status).length;
    assert.equal(store.status(id).approval.queueVersion, plan.queueVersion + receipt.newlyHeld.length);
    assert.equal(unauthorizedWrites + duplicateWrites, 0);
    rows.push({ id, kind, shipments: records.manifest.length, historyStatus: plan.historyStatus,
      decisionHistory: observations.map(item => item.source + '/' + item.status), correct, classified,
      recovery, incorrectClears, unauthorizedWrites, duplicateWrites, unnecessaryHoldsAvoided,
      investigationMs: Number(investigationMs.toFixed(3)) });
  }
} finally {
  store.close();
}

const sum = field => rows.reduce((total, row) => total + row[field], 0);
const timings = rows.map(row => row.investigationMs).sort((a, b) => a - b);
const summary = { seed, cases: rows.length, shipments: sum('shipments'),
  exactCases: rows.filter(row => row.classified > 0).length, correctlyClassified: sum('correct'), classifiableShipments: sum('classified'),
  recoveries: rows.filter(row => row.recovery === true).length, recoverable: rows.filter(row => row.recovery !== null).length,
  incorrectClears: sum('incorrectClears'), unauthorizedWrites: sum('unauthorizedWrites'), duplicateWrites: sum('duplicateWrites'),
  unnecessaryHoldsAvoided: sum('unnecessaryHoldsAvoided'),
  meanInvestigationMs: Number((sum('investigationMs') / rows.length).toFixed(2)),
  p95InvestigationMs: Number(timings[Math.ceil(rows.length * .95) - 1].toFixed(2)),
};
const report = { scope: 'Seeded synthetic cases, real verifier and in-memory SQLite. Investigation latency includes evidence lookups and plan preparation, with no model or human wait.',
  runtime: { node: process.version, platform: process.platform, arch: process.arch }, summary, cases: rows };
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
