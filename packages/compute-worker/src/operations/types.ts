import type {
  WorkerOperationEvent,
  WorkerOperationKind,
  WorkerOperationState,
  WorkerJobErrorShape,
  WorkerJobTiming,
  WorkerOperationProgress,
} from '../operations/contracts';

export type OperationState<Result = unknown> = WorkerOperationState<Result>;
export type OperationEvent<Result = unknown> = WorkerOperationEvent<Result>;

export interface QueuedOperation<TPayload = unknown> {
  jobId: string;
  opId: string;
  opKey: string;
  kind: WorkerOperationKind;
  queuedAt: number;
  payload: TPayload;
}

export interface OperationAttemptUpdate {
  opId: string;
  deliveryAttempt: number;
  updatedAt: number;
  timing?: WorkerJobTiming;
}

export interface JobAttempt {
  opId: string;
  operationKey: string;
  attempt: number;
  signal: AbortSignal;
  assertActive: () => Promise<void>;
}

export type JobExecution<Progress = never> = JobAttempt & {
  onProgress: (progress: Progress) => Promise<void>;
  slot?: JobExecutionSlot;
};

export interface JobExecutionSlot {
  /** Whether work of the same action is waiting for a slot. */
  isContended: () => boolean;
  /** Lets waiting work of the same action run first; resolves once this run may continue or is aborted. */
  yieldIfContended: (signal?: AbortSignal) => Promise<void>;
  /** Gives the slot up for the rest of the run. */
  release: () => void;
}

export type OperationAttemptOutcome =
  | { status: 'succeeded'; result: unknown }
  | { status: 'failed'; error: WorkerJobErrorShape };

export interface OperationExecution {
  claimAttempt(input: OperationAttemptUpdate & { jobId: string; queueDeadline?: number; willRun?: boolean }): Promise<
    'claimed' | 'expired' | 'superseded' | 'missing' | 'succeeded' | 'failed'
  >;
  updateAttempt(input: OperationAttemptUpdate & { progress?: WorkerOperationProgress }): Promise<boolean>;
  settleAttempt(input: OperationAttemptUpdate & OperationAttemptOutcome): Promise<boolean>;
}

export interface OperationQueue<TPayload = unknown> {
  enqueue(job: QueuedOperation<TPayload>): Promise<void>;
  claimNext(kind: WorkerOperationKind): Promise<QueuedOperation<TPayload> | null>;
  size(kind?: WorkerOperationKind): number;
}

export interface OperationIndexEntry {
  opId: string;
}

export interface OperationStateRecord<Result = unknown> {
  state: OperationState<Result>;
  revision: number;
}

export interface OperationStateStore<Result = unknown> {
  getOpState(opId: string): Promise<OperationState<Result> | null>;
  getOpStateRecord(opId: string): Promise<OperationStateRecord<Result> | null>;
  putOpState(state: OperationState<Result>): Promise<void>;
  compareAndSetOpState(input: {
    opId: string;
    expectedRevision: number;
    newState: OperationState<Result>;
  }): Promise<boolean>;
  getOpIndex(opKey: string): Promise<OperationIndexEntry | null>;
  compareAndSetOpIndex(input: {
    opKey: string;
    newOpId: string;
    expectedOpId: string | null;
  }): Promise<boolean>;
}

export interface OperationEventStream<Result = unknown> {
  append(opId: string, snapshot: OperationState<Result>): Promise<OperationEvent<Result>>;
  listSince(opId: string, sinceEventId: number, limit?: number): Promise<OperationEvent<Result>[]>;
  subscribe(input: {
    opId: string;
    sinceEventId?: number;
    onEvent: (event: OperationEvent<Result>) => void | Promise<void>;
    onError?: (error: unknown) => void;
  }): Promise<() => void>;
}

export interface OperationClock {
  now(): number;
}

export interface OperationIdFactory {
  opId(): string;
  jobId(): string;
}

export interface OperationLifecycleConfig {
  opStaleMs: number;
  maxCasRetries?: number;
}
