import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const readFixture = name => JSON.parse(readFileSync(new URL('../data/' + name, import.meta.url), 'utf8'));
export const fixtures = {
  alert: readFixture('supplier-alert.json'),
  assembly: readFixture('assembly.json'),
  expanded: readFixture('assembly-expanded.json'),
  shipments: readFixture('shipments.json'),
  evidence: readFixture('evidence.json'),
  cases: readFixture('cases.json'),
  sources: readFixture('source-catalog.json'),
};
export const caseIds = Object.keys(fixtures.cases);
export const lookups = Object.keys(fixtures.sources);
export const historyLimit = 128;
const searchVisitLimit = 50_000;

const kitIds = fixtures.shipments.map(row => row.kitId).sort();
for (const profile of [fixtures.assembly, fixtures.expanded]) {
  const assembled = [...profile.directSuspect, ...profile.directClear, ...Object.values(profile.trays).flat()].sort();
  if (new Set(kitIds).size !== kitIds.length || kitIds.join(',') !== assembled.join(',') ||
    Object.values(profile.lotCounts).some(count => !Number.isInteger(count) || count < 0) ||
    Object.values(profile.lotCounts).reduce((sum, count) => sum + count, 0) !== Object.keys(profile.trays).length ||
    !Object.hasOwn(profile.lotCounts, profile.suspectLot)) throw new Error('Invalid synthetic assembly ledger.');
}
for (const [name, source] of Object.entries(fixtures.sources)) {
  if (!['lot_locations', 'manifest_count'].includes(source.effect) || source.effort <= 0 || source.latencySeconds < 0 ||
    source.reliability < 0 || source.reliability > 1) throw new Error('Invalid estimates for source ' + name);
}
for (const entry of Object.values(fixtures.cases)) {
  if (!Object.hasOwn(fixtures.evidence, entry.evidenceKey) ||
    Object.keys(fixtures.evidence[entry.evidenceKey]).some(key => !lookups.includes(key))) throw new Error('Invalid case evidence catalog.');
}

export function requireCase(caseId) {
  if (!caseIds.includes(caseId)) throw new Error('Unknown demo case. Choose ' + caseIds.join(', ') + '.');
}

export function caseRecords(caseId) {
  requireCase(caseId);
  const config = fixtures.cases[caseId];
  return {
    config,
    alert: config.alert || fixtures.alert,
    assembly: config.profile === 'expanded' ? fixtures.expanded : fixtures.assembly,
    evidence: fixtures.evidence[config.evidenceKey],
    manifest: fixtures.shipments,
  };
}

export function readSupplierAlert(caseId) {
  const { alert } = caseRecords(caseId);
  return { caseId, messageRef: alert.reference, subject: alert.subject || 'Quality hold request', message: alert.text };
}

export function verifyLot(caseId, hint) {
  const { assembly } = caseRecords(caseId);
  const canonical = typeof hint === 'string' ? hint.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
  return canonical === assembly.suspectLot;
}

export function provenanceKey({ config, assembly }) {
  return JSON.stringify([config.lineage, assembly.run, assembly.reference, assembly.suspectLot]);
}

export function verifiedForAssembly(observation, assembly) {
  return observation?.status === 'verified' && observation.run === assembly.run &&
    Object.hasOwn(assembly.trays, observation.tray) && Object.hasOwn(assembly.lotCounts, observation.lot) &&
    typeof observation.ref === 'string' && observation.ref.length > 0;
}

export function enumerateHistories(assembly, facts = [], limit = historyLimit) {
  const trayNames = Object.keys(assembly.trays).sort();
  const remaining = new Map(Object.entries(assembly.lotCounts));
  const counts = [...remaining.values()];
  if (counts.some(count => !Number.isInteger(count) || count < 0) ||
      counts.reduce((sum, count) => sum + count, 0) !== trayNames.length) return { histories: [], bounded: false };
  const domains = trayNames.map(tray => [...remaining.keys()].filter(lot =>
    (!assembly.allowedLots?.[tray] || assembly.allowedLots[tray].includes(lot)) &&
    facts.every(fact => fact.tray !== tray || fact.lot === lot)));
  const assignment = [];
  const histories = [];
  let bounded = false;
  let visits = 0;

  function visit(index) {
    if (bounded) return;
    if (++visits > searchVisitLimit) {
      bounded = true;
      return;
    }
    if (index === trayNames.length) {
      if (histories.length === limit) {
        bounded = true;
        return;
      }
      const suspectTrays = trayNames.filter((_, i) => assignment[i] === assembly.suspectLot);
      const affected = new Set(assembly.directSuspect);
      for (const tray of suspectTrays) for (const kit of assembly.trays[tray]) affected.add(kit);
      histories.push({
        label: trayNames.map((tray, i) => tray + '=' + assignment[i]).join(', '),
        suspectTrays,
        affected,
      });
      return;
    }
    for (const lot of domains[index]) {
      if (remaining.get(lot) === 0) continue;
      remaining.set(lot, remaining.get(lot) - 1);
      assignment[index] = lot;
      visit(index + 1);
      remaining.set(lot, remaining.get(lot) + 1);
    }
  }

  visit(0);
  return { histories, bounded };
}

function partition(ids, histories) {
  const countByKit = new Map(ids.map(id => [id, 0]));
  for (const history of histories) {
    for (const id of history.affected) countByKit.set(id, countByKit.get(id) + 1);
  }
  return {
    confirmed: ids.filter(id => countByKit.get(id) === histories.length),
    possible: ids.filter(id => countByKit.get(id) > 0 && countByKit.get(id) < histories.length),
    cleared: ids.filter(id => countByKit.get(id) === 0),
  };
}

function conservative(assembly, ids) {
  const confirmed = [...assembly.directSuspect].sort();
  const cleared = [...assembly.directClear].sort();
  const fixed = new Set([...confirmed, ...cleared]);
  return { confirmed, cleared, possible: ids.filter(id => !fixed.has(id)) };
}

function checksFor({ evidence }, plan, histories, attempted, ids) {
  if (plan.possible.length === 0 || plan.historyStatus !== 'exact') return [];
  return [...new Set([...Object.keys(evidence), 'shipment_count'])]
    .filter(id => !attempted.has(id))
    .map(source => {
      const entry = fixtures.sources[source];
      const groups = new Map();
      for (const history of histories) {
        const outcome = entry.effect === 'lot_locations' ? history.suspectTrays.join(',') : 'same';
        if (!groups.has(outcome)) groups.set(outcome, []);
        groups.get(outcome).push(history);
      }
      let unresolved = 0;
      for (const group of groups.values()) unresolved += partition(ids, group).possible.length * group.length;
      const resolves = plan.possible.length - unresolved / histories.length;
      const score = resolves * entry.reliability / (entry.effort + entry.latencySeconds / 10);
      return { source, label: entry.label, resolves, score,
        reliability: entry.reliability, effort: entry.effort, latencySeconds: entry.latencySeconds };
    })
    .sort((a, b) => b.score - a.score || a.latencySeconds - b.latencySeconds || a.source.localeCompare(b.source));
}

export function investigate(caseId, observed = [], memory = null, runRevision = 0) {
  return investigateRecords(caseId, caseRecords(caseId), observed, memory, runRevision);
}

export function investigateRecords(caseId, records, observed = [], memory = null, runRevision = 0) {
  const { assembly, alert, manifest } = records;
  const ids = manifest.map(row => row.kitId).sort();
  const verified = [memory, ...observed].filter(item => verifiedForAssembly(item, assembly));
  const reportedConflict = observed.some(item => item.status === 'conflicting' && item.run === assembly.run);
  const feasible = reportedConflict ? { histories: [], bounded: false } : enumerateHistories(assembly, verified);
  const conflict = !feasible.bounded && feasible.histories.length === 0;
  const bounded = feasible.bounded;
  const historyStatus = conflict ? 'inconsistent' : bounded ? 'limit_exceeded' : 'exact';
  const scope = historyStatus === 'exact' ? partition(ids, feasible.histories) : conservative(assembly, ids);
  const holdIds = [...scope.confirmed, ...scope.possible].sort();
  const refs = [...new Set([alert.reference, assembly.reference, ...observed.map(item => item.ref), ...verified.map(item => item.ref)])];
  const evidenceVersion = digest([...new Set([memory, ...observed].filter(Boolean).map(item => JSON.stringify(item)))].sort());
  const summary = {
    caseId, runRevision, evidenceVersion, lot: assembly.suspectLot, run: assembly.run, ...scope, holdIds, refs, conflict, bounded, historyStatus,
    historyCount: bounded ? null : feasible.histories.length,
    histories: historyStatus === 'exact' ? feasible.histories.slice(0, 6).map(history => history.label) : [],
    counts: { confirmed: scope.confirmed.length, possible: scope.possible.length, cleared: scope.cleared.length },
  };
  const planId = digest(summary).slice(0, 24);
  const plan = { ...summary, planId };
  const checks = checksFor(records, plan, feasible.histories, new Set(observed.map(item => item.source)), ids);
  return { plan, checks };
}

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function sourceResponse(caseId, source) {
  return recordResponse(caseRecords(caseId), source);
}

export function recordResponse({ evidence, manifest }, source) {
  if (source === 'shipment_count') return { status: 'observed', ref: 'MANIFEST-COUNT', rowCount: manifest.length };
  if (!Object.hasOwn(evidence, source)) throw new Error('This source is unavailable for the selected assembly run.');
  return evidence[source];
}

export function previewCases() {
  return caseIds.map(id => {
    const { config, evidence } = caseRecords(id);
    const first = investigate(id);
    const observations = Object.entries(evidence).map(([source, result]) => ({ source, ...result }));
    return { id, label: config.label, before: first.plan, checks: first.checks,
      preview: investigate(id, observations).plan,
      sources: observations.map(item => ({ source: item.source, status: item.status, ref: item.ref })) };
  });
}
