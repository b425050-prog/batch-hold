import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { caseIds, caseRecords, digest, investigateRecords, provenanceKey, recordResponse, verifiedForAssembly } from './case.mjs';

const defaultCases = Object.fromEntries(caseIds.map(id => [id, caseRecords(id)]));
const ticketLifetimeMs = 5 * 60 * 1000;

export function databasePath() {
  return path.join(process.env.BATCH_HOLD_DATA_DIR || path.resolve('.batch-hold'), 'batch-hold.sqlite');
}

export function openStore(filename = databasePath(), { records = defaultCases, now = Date.now } = {}) {
  if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS shipments (scenario TEXT, kit TEXT, shipment TEXT, status TEXT NOT NULL, PRIMARY KEY (scenario, kit));
    CREATE TABLE IF NOT EXISTS attempts (scenario TEXT, source TEXT, payload TEXT NOT NULL, PRIMARY KEY (scenario, source));
    CREATE TABLE IF NOT EXISTS verified_provenance (scope TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS commits (scenario TEXT, plan TEXT, report TEXT NOT NULL, PRIMARY KEY (scenario, plan));
    CREATE TABLE IF NOT EXISTS demo_runs (scenario TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS queue_revisions (scenario TEXT PRIMARY KEY, version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS operator_approvals (
      scenario TEXT, plan TEXT, kits TEXT NOT NULL, evidence_version TEXT NOT NULL,
      queue_version INTEGER NOT NULL, ticket_digest TEXT NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY (scenario, plan)
    );
    CREATE TRIGGER IF NOT EXISTS queue_inserts AFTER INSERT ON shipments BEGIN
      INSERT INTO queue_revisions VALUES (NEW.scenario, 1) ON CONFLICT (scenario) DO UPDATE SET version = version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS queue_updates AFTER UPDATE ON shipments BEGIN
      INSERT INTO queue_revisions VALUES (OLD.scenario, 1) ON CONFLICT (scenario) DO UPDATE SET version = version + 1;
      INSERT INTO queue_revisions SELECT NEW.scenario, 1 WHERE NEW.scenario <> OLD.scenario
        ON CONFLICT (scenario) DO UPDATE SET version = version + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS queue_deletes AFTER DELETE ON shipments BEGIN
      INSERT INTO queue_revisions VALUES (OLD.scenario, 1) ON CONFLICT (scenario) DO UPDATE SET version = version + 1;
    END;
  `);
  const seed = db.prepare('INSERT OR IGNORE INTO shipments VALUES (?, ?, ?, ?)');
  const list = db.prepare('SELECT kit AS kitId, shipment, status FROM shipments WHERE scenario = ? ORDER BY kit');
  const attempt = db.prepare('INSERT OR REPLACE INTO attempts VALUES (?, ?, ?)');
  const attempts = db.prepare('SELECT source, payload FROM attempts WHERE scenario = ? ORDER BY source');
  const getMemory = db.prepare('SELECT payload FROM verified_provenance WHERE scope = ?');
  const saveMemory = db.prepare('INSERT OR REPLACE INTO verified_provenance VALUES (?, ?)');
  const forget = db.prepare('DELETE FROM verified_provenance WHERE scope = ?');
  const previousCommit = db.prepare('SELECT report FROM commits WHERE scenario = ? AND plan = ?');
  const saveCommit = db.prepare('INSERT INTO commits VALUES (?, ?, ?)');
  const hold = db.prepare("UPDATE shipments SET status = 'HELD' WHERE scenario = ? AND kit = ? AND status = 'READY'");
  const seedRun = db.prepare('INSERT OR IGNORE INTO demo_runs VALUES (?, 0)');
  const getRun = db.prepare('SELECT revision FROM demo_runs WHERE scenario = ?');
  const getQueueRevision = db.prepare('SELECT version FROM queue_revisions WHERE scenario = ?');
  const getApproval = db.prepare('SELECT * FROM operator_approvals WHERE scenario = ? AND plan = ?');
  const saveApproval = db.prepare('INSERT OR REPLACE INTO operator_approvals VALUES (?, ?, ?, ?, ?, ?, ?)');

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  transaction(() => {
    for (const [caseId, { manifest }] of Object.entries(records)) {
      seedRun.run(caseId);
      for (const row of manifest) seed.run(caseId, row.kitId, row.shipment, 'READY');
    }
  });

  function recordsFor(caseId) {
    if (!Object.hasOwn(records, caseId)) throw new Error('Unknown investigation case.');
    return records[caseId];
  }

  function current(caseId) {
    const caseData = recordsFor(caseId);
    const evidence = attempts.all(caseId).map(row => ({ source: row.source, ...JSON.parse(row.payload) }));
    const saved = getMemory.get(provenanceKey(caseData));
    const memory = saved ? JSON.parse(saved.payload) : null;
    const { plan, checks } = investigateRecords(caseId, caseData, evidence, memory, getRun.get(caseId).revision);
    const queueVersion = getQueueRevision.get(caseId)?.version ?? 0;
    return { evidence, memory, plan, checks, queueVersion };
  }

  function readCase(caseId) {
    const { plan, checks, memory } = current(caseId);
    return {
      assembly: recordsFor(caseId).assembly,
      queue: list.all(caseId).filter(row => plan.holdIds.includes(row.kitId)),
      scope: plan,
      nextChecks: checks,
      verifiedLinkFromEarlierRun: plan.conflict ? null : memory,
    };
  }

  function readEvidence(caseId, source) {
    const caseData = recordsFor(caseId);
    return transaction(() => {
      const result = recordResponse(caseData, source);
      attempt.run(caseId, source, JSON.stringify(result));
      const { plan, memory } = current(caseId);
      if (plan.conflict && memory) {
        attempt.run(caseId, 'prior_verified_link', JSON.stringify({
          status: 'conflicting', ref: memory.ref, run: caseData.assembly.run,
        }));
        forget.run(provenanceKey(caseData));
      } else if (!plan.conflict && verifiedForAssembly(result, caseData.assembly)) {
        saveMemory.run(provenanceKey(caseData), JSON.stringify({ source, ...result }));
      }
      const updated = current(caseId);
      return { lookup: { source, ...result }, scope: updated.plan, nextChecks: updated.checks };
    });
  }

  function proposal({ plan, checks, queueVersion }) {
    const nextCheck = checks.find(check => check.score > 0);
    if (nextCheck) return { status: 'evidence_pending', nextCheck, currentScope: plan };
    return {
      status: plan.holdIds.length ? 'ready_for_human_approval' : 'no_hold_needed',
      ...plan, queueVersion,
      action: plan.possible.length ? 'Temporary hold on confirmed and possible kits' : 'Hold on confirmed kits',
      followUp: plan.conflict ? 'Reconcile the conflicting records with the station lead.' :
        plan.bounded ? 'Ask the station lead to narrow the ambiguous assembly scope.' :
        plan.possible.length ? 'Request a new physical tray scan.' : 'Give the exact hold list to the fulfillment lead.',
    };
  }

  function prepareHold(caseId) {
    return proposal(current(caseId));
  }

  function planMatches(plan, planId, kitIds) {
    return plan.status === 'ready_for_human_approval' && plan.planId === planId &&
      JSON.stringify([...kitIds].sort()) === JSON.stringify(plan.holdIds);
  }

  // Called only by the operator route after it authenticates the separate operator key.
  function authorizeHold({ caseId, planId, kitIds, evidenceVersion, queueVersion }) {
    return transaction(() => {
      const plan = prepareHold(caseId);
      if (!planMatches(plan, planId, kitIds) || plan.evidenceVersion !== evidenceVersion || plan.queueVersion !== queueVersion) {
        return { status: 'plan_mismatch', detail: 'Refresh the live queue and review the current plan.' };
      }
      if (previousCommit.get(caseId, planId)) return { status: 'already_committed', detail: 'This plan was already applied.' };
      const ticket = randomBytes(16).toString('hex');
      const expiresAt = now() + ticketLifetimeMs;
      saveApproval.run(caseId, planId, JSON.stringify(plan.holdIds), evidenceVersion, queueVersion, digest(ticket), expiresAt);
      return { status: 'authorized', ticket, expiresAt };
    });
  }

  function commitHold(caseId, planId, kitIds, ticket) {
    return transaction(() => {
      const approved = getApproval.get(caseId, planId);
      const hasTicket = approved && typeof ticket === 'string' && approved.ticket_digest === digest(ticket);
      const kits = JSON.stringify([...kitIds].sort());
      const existing = previousCommit.get(caseId, planId);
      if (existing && hasTicket && approved.kits === kits) return { ...JSON.parse(existing.report), replayed: true };
      const plan = prepareHold(caseId);
      if (!planMatches(plan, planId, kitIds)) {
        return { status: 'plan_mismatch', detail: 'Review and authorize the current plan and its exact kit IDs.' };
      }
      if (!hasTicket || approved.kits !== kits || approved.expires_at <= now()) {
        return { status: 'authorization_required', detail: 'Authorize this exact plan in the operator console and use its current ticket.' };
      }
      if (approved.evidence_version !== plan.evidenceVersion || approved.queue_version !== plan.queueVersion) {
        return { status: 'approval_stale', detail: 'The live queue or evidence changed. Refresh and authorize the updated plan.' };
      }
      const changed = plan.holdIds.filter(id => hold.run(caseId, id).changes === 1);
      const rows = list.all(caseId);
      const heldQueue = rows.filter(row => row.status === 'HELD').map(row => row.kitId);
      const readyInQueue = rows.filter(row => row.status === 'READY').map(row => row.kitId);
      const operatorReport = [
        'The mock queue has ' + heldQueue.length + ' held and ' + readyInQueue.length + ' ready.',
        'Approved kit IDs are ' + plan.holdIds.join(', ') + '.',
        'Evidence references are ' + plan.refs.join(', ') + '.',
        plan.followUp,
      ].join('\n');
      const report = {
        status: 'committed', caseId, lot: plan.lot, planId,
        holdIds: plan.holdIds, newlyHeld: changed,
        heldQueue, readyInQueue, operatorReport,
        counts: plan.counts, evidence: plan.refs, followUp: plan.followUp,
      };
      saveCommit.run(caseId, planId, JSON.stringify(report));
      return report;
    });
  }

  function status(caseId) {
    const state = current(caseId);
    const { plan, memory, evidence } = state;
    const approval = proposal(state);
    if (previousCommit.get(caseId, plan.planId)) approval.status = 'committed';
    return { caseId, queue: list.all(caseId), scope: plan, memory: plan.conflict ? null : memory, evidence, approval };
  }

  function reset(caseId) {
    const caseData = recordsFor(caseId);
    transaction(() => {
      db.prepare('UPDATE demo_runs SET revision = revision + 1 WHERE scenario = ?').run(caseId);
      db.prepare("UPDATE shipments SET status = 'READY' WHERE scenario = ?").run(caseId);
      db.prepare('DELETE FROM attempts WHERE scenario = ?').run(caseId);
      forget.run(provenanceKey(caseData));
      db.prepare('DELETE FROM commits WHERE scenario = ?').run(caseId);
      db.prepare('DELETE FROM operator_approvals WHERE scenario = ?').run(caseId);
    });
  }

  return { readCase, readEvidence, prepareHold, authorizeHold, commitHold, status, reset, close: () => db.close() };
}
