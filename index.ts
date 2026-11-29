import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { ToolLoopAgent, stepCountIs, pruneMessages } from 'ai';
import { buildSystemPrompt } from './src/system';
import { writeTrace } from './src/trace';
import {
  createBashTool,
  createApproval,
  createEditTool,
  createReadTool,
  createGrepTool,
  createTaskTool,
} from './src/tools';
import { createSandbox } from './src/create-sandbox';
import { createLifecycle } from './src/create-lifecycle';
import { appendUsage, prepareUsageData } from './src/usage-csv';

const cwd = process.argv[2] || process.cwd();
const sandboxType = process.env.SANDBOX || 'local';

const lifecycle = createLifecycle();
const sandbox = await createSandbox(sandboxType, cwd);

await lifecycle.afterStart?.(sandbox);

const client = createOpenRouter({
  apiKey: process.env.OPENROUTER_API_KEY,
});

const DEFAULT_MODEL = 'z-ai/glm-5.3-flash';
const SUBAGENT_MODEL = 'inclusionai/ling-3.0-flash-vl';

const MODELS = [
  'google/gemma-4-31b-it:free',
  'nvidia/nemotron-3-super-120b-a12b:free',
  'poolside/laguna-s-2.1:free',
] as const satisfies string[];

const model = client(DEFAULT_MODEL, {
  extraBody: {
    models: MODELS,
    provider: {
      allow_fallbacks: true,
    },
  },
});

const subagentModel = client(SUBAGENT_MODEL, {
  extraBody: {
    models: MODELS,
    provider: {
      allow_fallbacks: true,
    },
  },
});

const projectContext = await sandbox
  .readFile('AGENTS.md')
  .catch(() => undefined);

const tools = {
  read: createReadTool(sandbox),
  grep: createGrepTool(sandbox),
  edit: createEditTool(sandbox),
  bash: createBashTool(sandbox, createApproval({ mode: 'interactive' })),
};

const toolsWithTask = {
  ...tools,
  task: createTaskTool({
    sandbox,
    tools: { read: tools.read, grep: tools.grep, edit: tools.edit },
    models: {
      explorer: subagentModel,
      executor: subagentModel,
    },
  }),
};

const instructions = buildSystemPrompt({
  workingDirectory: sandbox.workingDirectory,
  sandboxType: sandbox.type,
  toolNames: Object.keys(toolsWithTask),
  projectContext,
});

const agent = new ToolLoopAgent({
  model,
  instructions,
  tools: toolsWithTask,
  onStepFinish: (s) => appendUsage('usage.csv', prepareUsageData(s)),
  prepareStep: async ({ messages }) => ({
    messages: pruneMessages({
      messages,
      toolCalls: 'none',
    }),
  }),
  stopWhen: stepCountIs(25),
});

const prompt = process.argv.slice(3).join(' ') || 'Hello!';

try {
  const response = await agent.generate({ prompt });

  await writeTrace('response.json', instructions, response.steps);

  console.log(response.text);
  console.log(`\n(${response.steps.length} steps)`);
} finally {
  await lifecycle.beforeStop?.(sandbox);
  await sandbox.stop();
}
