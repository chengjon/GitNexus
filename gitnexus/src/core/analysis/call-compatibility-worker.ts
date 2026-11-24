import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
  CallCompatibilityCaller,
  CallCompatibilityFile,
  CallCompatibilityProvider,
  CallCompatibilityTarget,
} from '../ingestion/call-compatibility.js';
import { queryCompatibilityCallers, type CallCompatibilityReport } from './call-compatibility.js';

const _require = createRequire(import.meta.url);

/** Plain-data payload; everything here survives structured clone. */
export interface CallCompatibilityWorkerInput {
  image: {
    directory: string;
    scope: string;
    base?: string;
    files: readonly CallCompatibilityFile[];
  };
  targets: CallCompatibilityTarget[];
  callerSourceUnavailable?: string;
}

export interface CallCompatibilityCallerRequest {
  type: 'callers';
  id: number;
  ids: string[];
  relationTypes: string[];
}

export interface CallCompatibilityCallerResponse {
  type: 'callers';
  id: number;
  /** `null` mirrors a failed batch — the check degrades to caller-query-failed. */
  rows: CallCompatibilityCaller[] | null;
}

export interface CallCompatibilityWorkerDone {
  type: 'done';
  report: CallCompatibilityReport;
  errors: { context: string; message: string }[];
}

/**
 * Main → worker stop request. Sent only after the main side has timed the
 * check out; the entry exits its thread at its next safe point. terminate()
 * is never used — see checkCallCompatibilityInWorker.
 */
export interface CallCompatibilityWorkerStop {
  type: 'stop';
}

/** Sibling entry file + tsx loader args; `.ts` beside this module in dev, `.js` in dist. */
export function callCompatibilityWorkerEntry(): { path: string; execArgv: string[] } {
  const self = fileURLToPath(import.meta.url);
  // Source/compiled worker selection is about the running GitNexus module:
  // the .ts sibling only exists when executing TypeScript sources (dev).
  const isDev = self.endsWith('.ts');
  return {
    path: path.join(
      path.dirname(self),
      isDev ? 'call-compatibility-worker-entry.ts' : 'call-compatibility-worker-entry.js',
    ),
    execArgv: isDev ? ['--import', pathToFileURL(_require.resolve('tsx/esm')).href] : [],
  };
}

export async function checkCallCompatibilityInWorker(
  graph: string,
  image: CallCompatibilityWorkerInput['image'],
  groups: ReadonlyMap<CallCompatibilityProvider, CallCompatibilityTarget[]>,
  onError: (context: string, error: unknown) => void,
  callerSourceUnavailable?: string,
  timeoutMs = 60_000,
): Promise<CallCompatibilityReport> {
  const targets = [...groups.values()].flat();
  const entry = callCompatibilityWorkerEntry();
  const worker = new Worker(entry.path, {
    workerData: { image, targets, callerSourceUnavailable } satisfies CallCompatibilityWorkerInput,
    execArgv: entry.execArgv,
  });

  return await new Promise<CallCompatibilityReport>((resolve, reject) => {
    let settled = false;
    // Graceful completion: the entry posts 'done' and returns, so the thread
    // exits on its own — terminating here races native teardown (SIGABRT under
    // vitest forks, observed 2026-11-23).
    const finish = (
      report: CallCompatibilityReport,
      errors: CallCompatibilityWorkerDone['errors'],
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const { context, message } of errors) onError(context, new Error(message));
      resolve(report);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // No terminate() here: an 'error' or unexpected 'exit' means the thread
      // is already dying or dead, and terminate() aimed at a thread inside a
      // native call aborts the whole process (see the timeout path below).
      reject(error);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // NEVER terminate() here. The hard timeout exists because the check can
      // still be mid-native (tree-sitter parses caller sources for minutes on
      // large diffs — factor-pool 2026-11-23/24), and terminate() aimed at a
      // thread inside native code throws `Napi::Error` in C++ and SIGABRTs
      // the whole CLI/server process (reproduced 2026-11-24: exit 134, core
      // dump — same pattern as #2432). It cannot be proven safe from outside,
      // so the worker is never force-killed at all: ask it to stop at its
      // next safe point and keep it ref'd so this process cannot exit while
      // it still holds native state. The report above is already honest —
      // `complete: false` with `signature-check-timed-out` means unseen, not
      // unaffected.
      try {
        worker.postMessage({ type: 'stop' });
      } catch {
        // The worker may have exited between the settle and this post; the
        // timeout report stands either way.
      }
      resolve({
        findings: [],
        complete: false,
        skipped: [{ reason: 'signature-check-timed-out' }],
      });
    }, timeoutMs);

    worker.on(
      'message',
      (message: CallCompatibilityWorkerDone | CallCompatibilityCallerRequest) => {
        if (message.type === 'callers') {
          void queryCompatibilityCallers(graph, message.ids, message.relationTypes, onError)
            .catch(() => null)
            .then((rows) => {
              if (settled) return;
              try {
                worker.postMessage({ type: 'callers', id: message.id, rows });
              } catch {
                // The worker may have stopped after this query was issued.
              }
            });
          return;
        }
        finish(message.report, message.errors);
      },
    );
    worker.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
    worker.on('exit', (code) => {
      if (!settled) fail(new Error(`call compatibility worker exited unexpectedly (code ${code})`));
    });
  });
}
