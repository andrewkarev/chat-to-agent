import {
  ToolLoopAgent,
  stepCountIs,
  tool,
  type LanguageModel,
  type ModelMessage,
  type PrepareStepResult,
  type StepResult,
  type ToolSet,
} from 'ai';
import { z } from 'zod';
import type { Sandbox } from '../sandbox';
import { createApproval, createBashTool } from './bash';
import type { createEditTool } from './edit';
import type { createGrepTool } from './grep';
import type { createReadTool } from './read';

export type SubagentRole = 'explorer' | 'executor';

export interface TaskToolOptions {
  sandbox: Sandbox;
  tools: SubagentTools;
  models: Record<SubagentRole, LanguageModel>;
  delegatedTrust?: string[];
}

type SubagentTools = {
  read: ReturnType<typeof createReadTool>;
  grep: ReturnType<typeof createGrepTool>;
  edit: ReturnType<typeof createEditTool>;
};

interface RoleConfig {
  label: string;
  maxSteps: number;
  tools: ToolSet;
  instructions: (workingDirectory: string) => string;
}

const DEFAULT_DELEGATED_TRUST = [
  'bun test',
  'bun run typecheck',
  'bunx tsc',
  'git status',
  'git diff',
  'git log',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'pwd',
  'which',
  'find',
];

const FINAL_STEP_PROMPT =
  'Step limit reached. Do not call tools. Write your final report now from what you have gathered.';

const DESCRIPTION = `
  Delegate a self-contained subtask to an isolated subagent.
  ROLES:
    - explorer: Read-only research agent (read, grep). Fast and cheap.
      Use for investigating the codebase, finding patterns, and gathering context.
    - executor: Implementation agent (read, grep, edit, delegated bash).
      Use for scoped changes or running permitted build, test, and typecheck commands.
  WHEN TO USE:
    - Broad codebase exploration that would clutter this conversation (explorer).
    - Scoped implementation or verification tasks (executor).
  WHEN NOT TO USE:
    - Narrow single-file or single-symbol lookups (use read or grep directly).
    - Tasks requiring interactive user decisions.
  HOW TO USE:
    - Make each task self-contained: subagents do not see this conversation.
      Include paths, symbol names, what to do, and what to report.
    - For parallel research, emit multiple explorer calls in one step with
      non-overlapping scope. Keep executor calls sequential to avoid conflicts.
`;

export function createTaskTool({
  sandbox,
  tools,
  models,
  delegatedTrust = DEFAULT_DELEGATED_TRUST,
}: TaskToolOptions) {
  const roles = createRoles(sandbox, tools, delegatedTrust);

  return tool({
    description: DESCRIPTION,
    inputSchema: z.object({
      role: z
        .enum(['explorer', 'executor'])
        .default('explorer')
        .describe('Subagent role to handle this task'),
      task: z.string().describe('Self-contained instructions for the subagent'),
    }),
    execute: async ({ role, task }) =>
      runSubagent(roles[role], models[role], sandbox.workingDirectory, task),
  });
}

function createRoles(
  sandbox: Sandbox,
  tools: SubagentTools,
  delegatedTrust: string[],
): Record<SubagentRole, RoleConfig> {
  const delegatedBash = createBashTool(
    sandbox,
    createApproval({ mode: 'delegated', trust: delegatedTrust }),
  );

  return {
    explorer: {
      label: 'Explorer',
      maxSteps: 10,
      tools: { read: tools.read, grep: tools.grep },
      instructions: (wd) =>
        `You are an explorer agent. Investigate the codebase and report back concisely with exact file paths and findings. Working directory: ${wd}`,
    },
    executor: {
      label: 'Executor',
      maxSteps: 15,
      tools: {
        read: tools.read,
        grep: tools.grep,
        edit: tools.edit,
        bash: delegatedBash,
      },
      instructions: (wd) =>
        `You are an executor agent. Complete the assigned task using your tools, verify your work, and report back concisely. Working directory: ${wd}`,
    },
  };
}

async function runSubagent(
  config: RoleConfig,
  model: LanguageModel,
  workingDirectory: string,
  task: string,
): Promise<string> {
  const subagent = new ToolLoopAgent({
    model,
    instructions: config.instructions(workingDirectory),
    tools: config.tools,
    onStepEnd: (step) => logStep(config.label, step),
    stopWhen: stepCountIs(config.maxSteps),
    prepareStep: ({ stepNumber, messages }) =>
      prepareFinalStep(stepNumber, messages, config.maxSteps),
  });

  try {
    const { text, steps } = await subagent.generate({ prompt: task });

    return formatResponse(config.label, text, steps, config.maxSteps);
  } catch (e: unknown) {
    return handleError(e);
  }
}

function formatResponse(
  label: string,
  text: string,
  steps: StepResult<ToolSet>[],
  maxSteps: number,
) {
  const limitNote = steps.length >= maxSteps ? ', step limit reached' : '';

  return text
    ? `[${label}: ${steps.length} steps${limitNote}]\n${text}`
    : `(no response from ${label.toLowerCase()} subagent)`;
}

function handleError(e: unknown): string {
  return Error.isError(e)
    ? `Subagent error: ${e.message}`
    : `Subagent error: ${e}`;
}

function logStep(label: string, step: StepResult<ToolSet>) {
  console.log(
    `\n[${label}] Model: ${step.model.modelId} | step: ${step.stepNumber} | input tokens: ${step.usage.inputTokens} | output tokens: ${step.usage.outputTokens}\n`,
  );
}

function prepareFinalStep(
  stepNumber: number,
  messages: ModelMessage[],
  maxSteps: number,
): PrepareStepResult<ToolSet> {
  return stepNumber === maxSteps - 1
    ? {
        toolChoice: 'none',
        activeTools: [],
        messages: [...messages, { role: 'user', content: FINAL_STEP_PROMPT }],
      }
    : {};
}
