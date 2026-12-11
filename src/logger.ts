import * as vscode from 'vscode';

let channel: vscode.OutputChannel | undefined;

/** Lazily created output channel used for every git invocation. */
export function output(): vscode.OutputChannel {
  if (!channel) {
    channel = vscode.window.createOutputChannel('GitDeck');
  }
  return channel;
}

export function log(message: string): void {
  output().appendLine(message);
}

export function logBlock(header: string, body: string, limit = 4000): void {
  output().appendLine(header);
  if (!body) {
    return;
  }
  const trimmed = body.trimEnd();
  const text =
    trimmed.length > limit
      ? `${trimmed.slice(0, limit)}\n… (${trimmed.length - limit} more characters)`
      : trimmed;
  for (const line of text.split(/\r?\n/)) {
    output().appendLine(`  ${line}`);
  }
}

export function disposeLogger(): void {
  channel?.dispose();
  channel = undefined;
}
