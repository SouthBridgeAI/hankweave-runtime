import fs from "node:fs";
import path from "node:path";
import { type ExecutionThread, findContinuationSessionId } from "./execution-thread.js";
import type { CodonId, HankweaveState, SessionId } from "./types/state-types.js";

/**
 * Where the removed Claude Agent SDK runtime (hankweave ≤ 0.13) persisted its
 * sessions. The embedded pi runtime keeps its sessions in `pi-sessions/` (and
 * reads the pre-reorg shim dir); it can never open an SDK transcript, so a
 * session file here is proof that the codon ran on the removed runtime.
 */
export const LEGACY_SDK_SESSIONS_DIR = ".hankweave/logs/claude-sessions";

export interface LegacySdkContinuation {
  /** The pending continue-previous codon. */
  codonId: CodonId;
  /** The predecessor session it would resume. */
  sessionId: SessionId;
  /** The SDK transcript that proves the predecessor ran on the removed runtime. */
  sessionFile: string;
}

/**
 * Pending `continueFromPrevious` codons whose predecessor session was written
 * by the removed Claude Agent SDK.
 *
 * "Pending" means the plan entry has no completed record in the thread, so
 * resuming would launch it; the predecessor session is resolved exactly the
 * way the runtime resolves it at launch (findContinuationSessionId), so this
 * refuses precisely the launches that would otherwise die mid-run with
 * "Agent session not found … Refusing to start a fresh session for a
 * continuation". Executions with no pending continuation, or whose
 * continuations are from pi codons, come back empty.
 */
export function findLegacySdkContinuations(
  thread: ExecutionThread | null,
  state: HankweaveState,
  executionPath: string,
): LegacySdkContinuation[] {
  if (!thread) return [];
  const completed = new Set(
    thread.codons.filter((tc) => tc.codon.status === "completed").map((tc) => tc.codon.codonId),
  );
  const found: LegacySdkContinuation[] = [];
  for (const entry of state.executionPlan ?? []) {
    if (entry.codon.continuationMode !== "continue-previous") continue;
    if (completed.has(entry.codonId)) continue;
    const sessionId = findContinuationSessionId(thread, entry.codonId, state);
    if (!sessionId) continue;
    const sessionFile = path.join(executionPath, LEGACY_SDK_SESSIONS_DIR, `${sessionId}.jsonl`);
    if (fs.existsSync(sessionFile)) {
      found.push({ codonId: entry.codonId, sessionId, sessionFile });
    }
  }
  return found;
}

/** The startup refusal for an execution that cannot continue on this version. */
function formatLegacySdkContinuationError(
  executionId: string,
  continuations: LegacySdkContinuation[],
): string {
  const detail = continuations
    .map((c) => `${c.codonId} (would resume session ${c.sessionId})`)
    .join(", ");
  return (
    `Execution ${executionId} has a continuation from a codon that ran on the removed ` +
    `Claude Agent SDK; finish it with hankweave 0.13.x or start a new execution (\`--new\`). ` +
    `Pending continuation(s): ${detail}.`
  );
}

/**
 * Refuse, early and explicitly, to resume an execution whose next
 * continuation would need a session written by the removed Claude Agent SDK
 * (upgrade policy, intermediates/71). No automatic fallback to a fresh
 * session: that would silently drop the conversation history the hank author
 * asked to keep.
 */
export function assertNoLegacySdkContinuations(
  thread: ExecutionThread | null,
  state: HankweaveState,
  executionPath: string,
): void {
  const continuations = findLegacySdkContinuations(thread, state, executionPath);
  if (continuations.length === 0) return;
  throw new Error(formatLegacySdkContinuationError(path.basename(executionPath), continuations));
}
