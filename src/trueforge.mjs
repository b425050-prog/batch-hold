import { readFile } from 'node:fs/promises';
import { TrueForge } from '@truefoundry/trueforge-sdk';
export { preparePrompt as prompt } from '../public/prompts.mjs';

export const agentName = 'batch-hold';

export function clientFor(baseUrl = 'http://127.0.0.1:8790') {
  return new TrueForge({ baseUrl, auth: false, timeoutInSeconds: 210, maxRetries: 0 });
}

export async function configureTrueForge({ baseUrl, mcpPort, mcpKey, modelUrl, modelId, modelKey }) {
  const tf = clientFor(baseUrl);
  const connector = 'batch-hold-mcp';
  const provider = 'batch-hold-local';
  await tf.settings.modelProviders.createOrUpdate({
    manifest: {
      type: 'custom', name: provider, baseUrl: modelUrl,
      ...(modelKey ? { auth: { apiKey: modelKey } } : {}),
      models: [{ modelId, name: 'demo-model', properties: { contextLength: 8192, maxOutputTokens: 1024 } }],
    },
  });
  await tf.settings.mcpServers.createOrUpdate({
    manifest: {
      name: connector, type: 'remote', description: 'Synthetic Batch Hold assembly evidence and shipping queue',
      url: 'http://127.0.0.1:' + mcpPort + '/mcp',
      auth: { type: 'header', headers: { Authorization: 'Bearer ' + mcpKey } },
    },
  });
  const instructions = await readFile(new URL('../agent/INSTRUCTIONS.md', import.meta.url), 'utf8');
  const manifest = {
    model: { type: 'fixed', name: provider + '/demo-model', params: { temperature: 0, maxTokens: 450, parallelToolCalls: false } },
    instructions,
    config: { iterationLimit: 18, dynamicSubAgents: { enabled: false }, generativeUi: { enabled: false }, askUserQuestions: { enabled: false } },
    mcpServers: [{ name: connector, preload: true, requireApprovalForTools: ['@write', 'commit_hold'] }],
  };
  const description = 'Batch Hold | Investigate a suspect lot, recover missing evidence and authorize an exact mock shipment hold.';
  for await (const agent of await tf.agents.list()) {
    if (agent.name === agentName) {
      return (await tf.agents.update(agent.id, { description, manifest })).data;
    }
  }
  return (await tf.agents.create({ name: agentName, description, manifest })).data;
}
