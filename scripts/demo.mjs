import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, openSync, closeSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMcp } from '../src/mcp.mjs';
import { configureTrueForge, prompt } from '../src/trueforge.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const data = process.env.BATCH_HOLD_DATA_DIR || path.join(root, '.batch-hold');
const uiPort = Number(process.env.BATCH_HOLD_UI_PORT || 8790);
const mcpPort = Number(process.env.BATCH_HOLD_MCP_PORT || 8792);
const modelPort = Number(process.env.BATCH_HOLD_MODEL_PORT || 8794);
const baseUrl = 'http://127.0.0.1:' + uiPort;
const modelUrl = process.env.BATCH_HOLD_MODEL_BASE_URL || 'http://127.0.0.1:' + modelPort + '/v1';
const modelId = process.env.BATCH_HOLD_MODEL_ID || 'qwen3-4b';
const modelKey = process.env.BATCH_HOLD_MODEL_KEY;
const children = [];
let mcp;
let shuttingDown = false;

function stop(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  mcp?.close();
  for (const child of children) child.kill();
  process.exitCode = code;
}

function start(command, args, name, env = process.env) {
  const fd = openSync(path.join(data, name + '.log'), 'a');
  const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', fd, fd], windowsHide: true });
  closeSync(fd);
  children.push(child);
  child.once('error', error => {
    console.error(name + ' failed to start: ' + error.message);
    stop(1);
  });
  child.once('exit', code => {
    if (!shuttingDown) {
      console.error(name + ' exited with code ' + code + '. See ' + path.join(data, name + '.log'));
      stop(1);
    }
  });
  return child;
}

async function waitFor(url, label, headers = {}) {
  for (let i = 0; i < 75 && !shuttingDown; i++) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {
      // Startup readiness is retried while the process loads its model or database.
    }
    await delay(1000);
  }
  throw new Error(label + ' did not come up. See the logs in ' + data);
}

async function localKey(keyPath, bytes) {
  try {
    return (await readFile(keyPath, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    await writeFile(keyPath, randomBytes(bytes).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return (await readFile(keyPath, 'utf8')).trim();
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

try {
  process.env.BATCH_HOLD_DATA_DIR = data;
  await mkdir(data, { recursive: true });
  const operatorKeyPath = path.join(data, 'operator-key');
  const [mcpKey, operatorKey] = await Promise.all([
    localKey(path.join(data, 'mcp-key'), 24), localKey(operatorKeyPath, 32),
  ]);
  if (!process.env.BATCH_HOLD_MODEL_BASE_URL) {
    const local = path.join(data, 'model');
    const nearby = path.resolve(root, '../batch-hold-model');
    const modelDir = process.env.BATCH_HOLD_MODEL_DIR || (existsSync(local) ? local : nearby);
    const model = path.join(modelDir, 'Batch-Hold-Qwen3-4B.gguf');
    const llama = process.env.BATCH_HOLD_LLAMA_EXECUTABLE || path.join(modelDir, 'llama', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    if (!existsSync(llama) || !existsSync(model)) {
      throw new Error('Local model files are missing. Run scripts/setup-local-model.ps1, or set BATCH_HOLD_MODEL_BASE_URL and BATCH_HOLD_MODEL_ID.');
    }
    start(llama, [
      '--host', '127.0.0.1', '--port', String(modelPort), '--model', model, '--alias', modelId,
      '--ctx-size', '8192', '--parallel', '1', '--threads', '8', '--jinja', '--reasoning', 'off',
    ], 'llama');
  }

  mcp = await startMcp({ port: mcpPort, key: mcpKey, operatorKey, uiPort });
  const forgeData = path.join(data, 'trueforge');
  await mkdir(forgeData, { recursive: true });
  start(process.execPath, [path.join(root, 'node_modules/@truefoundry/trueforge/dist/cli.js'), '--port', String(uiPort)], 'trueforge', {
    ...process.env,
    HOST: '127.0.0.1', STANDALONE: 'true', SQLITE_PATH: path.join(forgeData, 'trueforge.sqlite'),
    PUBLIC_BASE_URL: baseUrl, ACCESS_LOGS: 'false', OUTBOUND_URL_ALLOWED_HOSTS: JSON.stringify(['127.0.0.1']),
  });
  console.log('Starting the local model, MCP tools and TrueForge.');
  await Promise.all([
    waitFor(baseUrl + '/api/v1/docs', 'TrueForge'),
    waitFor(modelUrl.replace(/\/$/, '') + '/models', 'Model server', modelKey ? { Authorization: 'Bearer ' + modelKey } : {}),
  ]);
  const agent = await configureTrueForge({ baseUrl, mcpPort, mcpKey, modelUrl, modelId, modelKey });
  console.log('TrueForge is ready at ' + baseUrl);
  console.log('Interactive judge console: http://127.0.0.1:' + mcpPort + '/demo');
  console.log('Operator key file: ' + operatorKeyPath);
  console.log('Open the batch-hold agent and paste: ' + prompt('archived-y'));
  console.log('Queue snapshot: http://127.0.0.1:' + mcpPort + '/state?case=archived-y');
  console.log('Agent: ' + agent.name);
} catch (error) {
  if (error.statusCode) {
    console.error('TrueForge setup returned HTTP ' + error.statusCode + '. Check the local connector and model settings.');
  } else {
    console.error(error.message);
  }
  stop(1);
}
