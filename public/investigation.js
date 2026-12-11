import { approvalPrompt, preparePrompt } from './prompts.mjs';

const byId = id => document.getElementById(id);
const select = byId('case');
let cases = [];
let stage = 'after';
let livePlan;
let authorization;
let refreshSequence = 0;

function element(tag, label, cssClass) {
  const node = document.createElement(tag);
  node.textContent = label;
  if (cssClass) node.className = cssClass;
  return node;
}

function paint() {
  const active = cases.find(item => item.id === select.value);
  if (!active) return;
  const plan = stage === 'before' ? active.before : active.preview;
  byId('before').setAttribute('aria-pressed', stage === 'before');
  byId('after').setAttribute('aria-pressed', stage === 'after');
  byId('summary').textContent = stage === 'before' ?
    'Assembly ledger before any evidence lookup.' : 'Preview from the selected synthetic evidence, using the same verifier as the agent.';
  const legend = { confirmed: 'Affected', possible: 'Uncertain', cleared: 'Cleared' };
  const values = Object.entries(legend);
  byId('metrics').replaceChildren(...values.map(([key, title]) => {
    const card = element('div', title, 'chip ' + key);
    card.prepend(element('strong', plan.counts[key]));
    return card;
  }));
  const kits = values.flatMap(([key, title]) => plan[key].map(id => ({ id, key, title }))).sort((a, b) => a.id.localeCompare(b.id));
  byId('kits').replaceChildren(...kits.map(({ id, key, title }) => {
    const card = element('li', title, 'chip ' + key);
    card.prepend(element('strong', id));
    return card;
  }));
  const caveat = plan.conflict ? ' The records are inconsistent.' : plan.bounded ? ' The history search exceeded its limit.' : '';
  byId('proposal').textContent = 'Proposed hold: ' + plan.holdIds.join(', ') + '.' + caveat;
  byId('ranking').replaceChildren(...active.checks.map(check => {
    const row = document.createElement('tr');
    row.append(element('td', check.label), element('td', check.resolves.toFixed(1)), element('td', check.score.toFixed(2)));
    return row;
  }));
}

async function refresh() {
  const selection = select.value;
  if (!selection) return;
  const sequence = ++refreshSequence;
  const isCurrent = () => select.value === selection && refreshSequence === sequence;
  try {
    const response = await fetch('/state?case=' + encodeURIComponent(selection));
    if (!response.ok) throw new Error('The live queue is temporarily unavailable.');
    const data = await response.json();
    if (!isCurrent()) return;
    const held = data.queue.filter(row => row.status === 'HELD').length;
    byId('queue').textContent = held + ' held, ' + (data.queue.length - held) + ' ready.';
    byId('trace').replaceChildren(...data.evidence.map(item => element('li', item.ref + ' · ' + item.status)));
    showApproval(data.approval);
  } catch (error) {
    if (isCurrent()) {
      byId('queue').textContent = error.message;
      showApproval(null);
    }
  }
}

function showApproval(plan) {
  const ready = plan?.status === 'ready_for_human_approval';
  if (!ready || livePlan?.planId !== plan.planId || livePlan.queueVersion !== plan.queueVersion) {
    authorization = undefined;
    byId('operator-key').value = '';
    byId('manual-approval').value = '';
    byId('manual-approval').hidden = true;
    byId('approval-status').textContent = '';
  }
  livePlan = ready ? plan : undefined;
  byId('authorize').hidden = !ready;
  byId('copy-approval').hidden = !authorization;
  byId('live-plan').textContent = ready ? 'Review the exact hold on ' + plan.holdIds.join(', ') + '. ' + plan.followUp :
    plan?.status === 'committed' ? 'The hold was applied to ' + plan.holdIds.join(', ') + '.' :
      'Run the investigation in TrueForge, then refresh the live queue.';
}

async function issueAuthorization(event) {
  event.preventDefault();
  const plan = livePlan;
  if (!plan) return;
  const key = byId('operator-key').value.trim();
  byId('operator-key').value = '';
  byId('issue').disabled = true;
  authorization = undefined;
  byId('copy-approval').hidden = true;
  byId('manual-approval').value = '';
  byId('manual-approval').hidden = true;
  try {
    const response = await fetch('/operator/authorize', {
      method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ caseId: plan.caseId, planId: plan.planId, kitIds: plan.holdIds,
        evidenceVersion: plan.evidenceVersion, queueVersion: plan.queueVersion }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail);
    if (livePlan?.planId !== plan.planId || livePlan.queueVersion !== plan.queueVersion) return;
    authorization = data;
    byId('copy-approval').hidden = false;
    byId('approval-status').textContent = 'Authorization issued for five minutes. Copy the prompt into the same TrueForge chat, then review its approval card.';
  } catch (error) {
    if (select.value === plan.caseId) byId('approval-status').textContent = error.message;
  } finally {
    byId('issue').disabled = false;
  }
}

async function initialize() {
  const response = await fetch('/preview');
  if (!response.ok) throw new Error('The investigation fixtures could not be loaded.');
  const payload = await response.json();
  cases = payload.cases;
  select.replaceChildren(...cases.map(item => {
    const option = element('option', item.label);
    option.value = item.id;
    return option;
  }));
  byId('agent').href = payload.agentUrl;
  select.addEventListener('change', () => { showApproval(null); paint(); refresh(); });
  byId('before').addEventListener('click', () => { stage = 'before'; paint(); });
  byId('after').addEventListener('click', () => { stage = 'after'; paint(); });
  byId('refresh').addEventListener('click', refresh);
  byId('copy').addEventListener('click', async () => {
    const prompt = preparePrompt(select.value);
    try {
      await navigator.clipboard.writeText(prompt);
      byId('notice').textContent = 'Prompt copied. Paste it in a fresh TrueForge chat.';
    } catch {
      byId('notice').textContent = prompt;
    }
  });
  byId('authorize').addEventListener('submit', issueAuthorization);
  byId('copy-approval').addEventListener('click', async () => {
    if (!livePlan || !authorization || authorization.expiresAt <= Date.now()) {
      byId('approval-status').textContent = 'The ticket expired. Authorize the current plan again.';
      return;
    }
    const prompt = approvalPrompt(livePlan, authorization.ticket);
    try {
      await navigator.clipboard.writeText(prompt);
      byId('approval-status').textContent = 'Approval prompt copied. Paste it into the same TrueForge chat.';
    } catch {
      byId('manual-approval').value = prompt;
      byId('manual-approval').hidden = false;
      byId('manual-approval').select();
      byId('approval-status').textContent = 'Copy the selected prompt into TrueForge.';
    }
  });
  paint();
  await refresh();
}

initialize().catch(error => { byId('notice').textContent = error.message; });
