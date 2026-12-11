import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { caseIds, lookups, previewCases, readSupplierAlert, verifyLot } from './case.mjs';
import { openStore } from './store.mjs';

function result(data, isError = false) {
  if (data.operatorReport) {
    return { content: [{ type: 'text', text: data.operatorReport }], structuredContent: data };
  }
  return { content: [{ type: 'text', text: JSON.stringify(data) }], ...(isError ? { isError: true } : {}) };
}

const dashboard = readFileSync(new URL('../public/investigation.html', import.meta.url));
const dashboardScript = readFileSync(new URL('../public/investigation.js', import.meta.url));
const dashboardCss = readFileSync(new URL('../public/investigation.css', import.meta.url));
const prompts = readFileSync(new URL('../public/prompts.mjs', import.meta.url));
const assets = new Map([
  ['/demo', ['text/html', dashboard]], ['/investigation.js', ['text/javascript', dashboardScript]],
  ['/investigation.css', ['text/css', dashboardCss]], ['/prompts.mjs', ['text/javascript', prompts]],
]);
const holdInput = {
  caseId: z.enum(caseIds), planId: z.string().regex(/^[a-f0-9]{24}$/),
  kitIds: z.array(z.string()).min(1).max(1000),
};
const operatorInput = z.strictObject({
  ...holdInput, evidenceVersion: z.string().regex(/^[a-f0-9]{64}$/), queueVersion: z.number().int().nonnegative(),
});

function connectTools(store) {
  const mcp = new McpServer({ name: 'batch-hold', version: '3.0.0' });
  const caseId = z.enum(caseIds);
  const read = { readOnlyHint: true, openWorldHint: false };
  mcp.registerTool('read_supplier_alert', {
    description: 'Start here. Retrieve the unstructured supplier message and identify the suspect lot.',
    inputSchema: { caseId }, annotations: read,
  }, ({ caseId }) => result(readSupplierAlert(caseId)));
  mcp.registerTool('inspect_batch', {
    description: 'Use the lot found in the supplier message to retrieve feasible histories and the ranked evidence sources.',
    inputSchema: { caseId, suspectLot: z.string().min(1) }, annotations: read,
  }, ({ caseId, suspectLot }) => verifyLot(caseId, suspectLot) ? result(store.readCase(caseId)) :
    result({ status: 'lot_mismatch', detail: 'Read the alert and pass the exact suspect lot code.' }, true));
  mcp.registerTool('lookup_evidence', {
    description: 'Check a source in the current ranked evidence catalog. Consult the updated rankings after every result or failure.',
    inputSchema: { caseId, source: z.enum(lookups) }, annotations: read,
  }, ({ caseId, source }) => {
    const data = store.readEvidence(caseId, source);
    return result(data, ['unreadable', 'missing'].includes(data.lookup.status));
  });
  mcp.registerTool('prepare_hold', {
    description: 'Prepare the exact hold proposal and evidence references, or return the next check still required.',
    inputSchema: { caseId }, annotations: read,
  }, ({ caseId }) => result(store.prepareHold(caseId)));
  mcp.registerTool('commit_hold', {
    description: 'Apply the exact authorized hold using the operator console ticket from the user. TrueForge asks the human to allow this call.',
    inputSchema: { ...holdInput, ticket: z.string().regex(/^[a-f0-9]{32}$/) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, ({ caseId, planId, kitIds, ticket }) => {
    const data = store.commitHold(caseId, planId, kitIds, ticket);
    return result(data, data.status !== 'committed');
  });
  return mcp;
}

function operatorAuthenticated(header, key) {
  if (!key || typeof header !== 'string') return false;
  const supplied = Buffer.from(header);
  const expected = Buffer.from('Bearer ' + key);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function authorizeOperator(req, res, store, operatorKey) {
  const send = (status, payload) => res.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(payload));
  if (req.method !== 'POST') return send(405, { detail: 'Use POST for operator authorization.' });
  if (!operatorAuthenticated(req.headers.authorization, operatorKey)) return send(401, { detail: 'The local operator key is required.' });
  let input;
  try {
    let body = '';
    req.setEncoding('utf8');
    for await (const part of req) {
      body += part;
      if (body.length > 8192) return send(413, { detail: 'The reviewed plan is too large.' });
    }
    input = operatorInput.parse(JSON.parse(body));
  } catch {
    return send(400, { detail: 'The reviewed plan details are invalid.' });
  }
  try {
    const data = store.authorizeHold(input);
    return send(data.status === 'authorized' ? 200 : 409, data);
  } catch {
    return send(500, { detail: 'The operator authorization could not be saved.' });
  }
}

export function startMcp({ port = 8792, key, operatorKey, uiPort = 8790, store = openStore() }) {
  if (operatorKey && (operatorKey === key || operatorKey.length < 32)) {
    throw new Error('Use a separate operator key of at least 32 characters.');
  }
  const host = '127.0.0.1';
  const server = createServer(async (req, res) => {
    const currentPort = server.address().port;
    const allowedHost = new Set([host + ':' + currentPort, 'localhost:' + currentPort]);
    const url = new URL(req.url, 'http://' + host);
    if (!allowedHost.has(req.headers.host) || (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
      res.writeHead(403).end('Loopback only');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'ready', cases: caseIds }));
      return;
    }
    if (req.method === 'GET' && assets.has(url.pathname)) {
      const [type, content] = assets.get(url.pathname);
      res.writeHead(200, {
        'Content-Type': type + '; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        'Cache-Control': 'no-store',
      }).end(content);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/preview') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify({ cases: previewCases(), agentUrl: 'http://127.0.0.1:' + uiPort + '/agents/batch-hold' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/state') {
      const caseId = url.searchParams.get('case') || caseIds[0];
      if (!caseIds.includes(caseId)) return res.writeHead(404).end('Unknown case');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(store.status(caseId), null, 2));
      return;
    }
    if (url.pathname === '/operator/authorize') return authorizeOperator(req, res, store, operatorKey);
    if (url.pathname !== '/mcp') return res.writeHead(404).end('Use /demo, /mcp, /health or /state');
    if (key && req.headers.authorization !== 'Bearer ' + key) return res.writeHead(401).end('Batch Hold connector key required');
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end('Use POST for stateless MCP');

    const mcp = connectTools(store);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void mcp.close(); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500).end('Local MCP request failed');
      console.error(error.message);
    }
  });
  server.on('close', () => store.close());
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
