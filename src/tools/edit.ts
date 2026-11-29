import { tool } from 'ai';
import { z } from 'zod';
import type { Sandbox } from '../sandbox';

const DESCRIPTION = `
  Edit an existing file by replacing an exact, unique text match.

  WHEN TO USE: modifying existing source code, config files, or documentation.

  WHEN NOT TO USE: reading files (use read), searching code (use grep),
    or running commands (use bash).

  DO NOT USE FOR: replacing ambiguous snippets without enough surrounding context.

  USAGE:
    - Read the target file first so oldText matches the exact characters and whitespace.
    - oldText must appear exactly once in the file; include surrounding lines if needed.
    - Set newText to an empty string to delete oldText.
`;

export function createEditTool(sandbox: Sandbox) {
  return tool({
    description: DESCRIPTION,
    inputSchema: z.object({
      path: z.string().describe('File path relative to working directory'),
      oldText: z.string().describe('Exact text to replace (must match once)'),
      newText: z.string().describe('Replacement text'),
    }),
    execute: async ({ path: filePath, oldText, newText }) => {
      if (!oldText) {
        return 'Error: oldText must not be empty.';
      }

      let content: string;

      try {
        content = await sandbox.readFile(filePath);
      } catch (e: unknown) {
        const message = Error.isError(e) ? e.message : String(e);
        return `Error reading ${filePath}: ${message}`;
      }

      const firstIndex = content.indexOf(oldText);

      if (firstIndex === -1) {
        return `Error: oldText not found in ${filePath}.`;
      }

      if (content.indexOf(oldText, firstIndex + oldText.length) !== -1) {
        return `Error: oldText matched multiple times in ${filePath}; include more surrounding context.`;
      }

      const updated = content.replace(oldText, () => newText);

      await sandbox.writeFile(filePath, updated);

      return `Edited ${filePath}`;
    },
  });
}
