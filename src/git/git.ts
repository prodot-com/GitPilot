import { execFile } from 'node:child_process';
import { log, logBlock } from '../logger';

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly cwd: string,
    readonly result: GitResult,
  ) {
    const detail = (result.stderr || result.stdout).trim() || `git exited with code ${result.exitCode}`;
    super(detail);
    this.name = 'GitError';
  }
}

const DEFAULT_TIMEOUT = 30_000;

/**
 * Runs git without a shell and without interactive prompts so the extension can
 * never hang on a password question. Credential helpers such as Git Credential
 * Manager still work because they answer non-interactively.
 */
export function runGit(args: string[], cwd: string, timeoutMs = DEFAULT_TIMEOUT): Promise<GitResult> {
  const started = Date.now();
  const printable = args.map(quoteArg).join(' ');
  log(`$ git ${printable}`);
  log(`  cwd: ${cwd}`);

  return new Promise<GitResult>((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_PAGER: 'cat',
          GIT_OPTIONAL_LOCKS: '0',
          GCM_INTERACTIVE: 'never',
        },
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : '';
        const err = typeof stderr === 'string' ? stderr : '';
        let exitCode = 0;
        if (error) {
          const candidate = (error as NodeJS.ErrnoException & { code?: unknown }).code;
          exitCode = typeof candidate === 'number' ? candidate : 1;
          if ((error as { killed?: boolean }).killed) {
            exitCode = 124;
          }
        }
        const duration = Date.now() - started;
        log(`  exit ${exitCode} in ${duration}ms`);
        if (exitCode !== 0) {
          logBlock('  stderr:', err || out);
        }
        resolve({ stdout: out, stderr: err, exitCode });
      },
    );
  });
}

export async function runGitOrThrow(
  args: string[],
  cwd: string,
  timeoutMs = DEFAULT_TIMEOUT,
): Promise<GitResult> {
  const result = await runGit(args, cwd, timeoutMs);
  if (result.exitCode !== 0) {
    throw new GitError(args, cwd, result);
  }
  return result;
}

export function networkTimeoutMs(): number {
  // Imported lazily to keep this module free of a hard vscode dependency edge.
  const configured = readConfiguredTimeout();
  return Math.max(10, configured) * 1000;
}

function readConfiguredTimeout(): number {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vscode = require('vscode') as typeof import('vscode');
    const value = vscode.workspace.getConfiguration('gitdeck').get<number>('networkTimeout', 180);
    return Number.isFinite(value) ? value : 180;
  } catch {
    return 180;
  }
}

export function quoteArg(arg: string): string {
  return /[\s"'$`\\]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

/** Splits a command line into arguments, honouring single and double quotes. */
export function splitCommandLine(input: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let hasContent = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else if (char === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i];
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasContent = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasContent) {
        args.push(current);
        current = '';
        hasContent = false;
      }
      continue;
    }
    current += char;
    hasContent = true;
  }
  if (hasContent) {
    args.push(current);
  }
  return args;
}

export function errorMessage(error: unknown): string {
  if (error instanceof GitError) {
    return firstMeaningfulLine(error.message);
  }
  if (error instanceof Error) {
    return firstMeaningfulLine(error.message);
  }
  return String(error);
}

function firstMeaningfulLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const interesting =
    lines.find((line) => /^(fatal|error):/i.test(line)) ??
    lines.find((line) => /^!\s*\[/.test(line) || /^remote:/i.test(line)) ??
    lines.find((line) => /^(fatal|error|warning):/i.test(line)) ??
    lines.find((line) => !line.startsWith('hint:') && !/^(To|From)\s/.test(line)) ??
    lines[0];
  return interesting ?? text.trim() ?? 'Unknown git error';
}
