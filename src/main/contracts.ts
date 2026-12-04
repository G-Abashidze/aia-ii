/**
 * Interfaces between the main-process modules. Each module is implemented
 * against these, so they can be built and tested independently.
 *
 *   providers/  -> ChatProvider, ProviderRegistry   (createProviderRegistry in providers/registry.ts)
 *   tools/      -> Tool, ToolRegistry               (createToolRegistry in tools/index.ts)
 *   store/      -> SettingsStore, SecretStore, SessionStore
 *   agent/      -> AgentService                     (createAgentService in agent/service.ts)
 */
import type { z } from 'zod';
import type { AgentEvent } from '@shared/ipc';
import type {
  ApprovalDecision,
  ApprovalPayload,
  AssistantPart,
  ChatMessage,
  ConnectionTestResult,
  ErrorInfo,
  LocalServerInfo,
  ModelInfo,
  ModelRef,
  PermissionMode,
  ProviderConfig,
  ProviderInput,
  ProviderReplay,
  RetryNotice,
  Session,
  SessionMeta,
  SessionSnapshot,
  Settings,
  ShellPreference,
  StopReason,
  TodoItem,
  ToolDisplay,
  Usage,
} from '@shared/types';

// ----------------------------- providers -----------------------------------

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema (type: object) for the arguments. */
  inputSchema: Record<string, unknown>;
}

export interface ChatRequest {
  model: string;
  system: string;
  /**
   * Provider-neutral history. Adapters convert it to their wire format; when an
   * assistant message carries `replay` produced by the same provider kind, the
   * adapter must send that native payload back verbatim instead.
   */
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxOutputTokens?: number;
  /** Ollama num_ctx; ignored elsewhere. */
  contextLength?: number | null;
  signal: AbortSignal;
}

export type ProviderStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; index: number; id: string; name: string }
  | { type: 'tool_input'; index: number; delta: string }
  /** Everything streamed so far is void (the request is being retried). */
  | { type: 'reset' }
  | { type: 'retry'; notice: RetryNotice };

/**
 * chat() NEVER rejects for provider/network problems or cancellation:
 *  - failure   -> stopReason 'error', `error` set, `parts` = what arrived (tool calls removed)
 *  - cancelled -> stopReason 'cancelled', `parts` = what arrived (tool calls removed)
 * Tool-call arguments are parsed by the adapter; unparseable JSON yields
 * `input: {}` plus `inputError`.
 */
export interface ChatResponse {
  parts: AssistantPart[];
  stopReason: StopReason;
  usage?: Usage;
  replay?: ProviderReplay;
  error?: ErrorInfo;
}

export interface ChatProvider {
  chat(request: ChatRequest, onEvent: (event: ProviderStreamEvent) => void): Promise<ChatResponse>;
  /** Throws AiaError on failure. */
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
}

/** The one error type thrown across main-process module boundaries. */
export class AiaError extends Error {
  readonly info: ErrorInfo;
  constructor(info: ErrorInfo) {
    super(info.message);
    this.name = 'AiaError';
    this.info = info;
  }
}

export interface ProviderRegistry {
  /** Builds the adapter for a configured provider. Throws AiaError (no_provider / no_api_key). */
  get(providerId: string): ChatProvider;
  getConfig(providerId: string): ProviderConfig | null;
  /** Creates or updates a provider (stores/removes the key in SecretStore) and persists settings. */
  save(input: ProviderInput): Promise<ProviderConfig>;
  remove(providerId: string): Promise<void>;
  test(input: ProviderInput): Promise<ConnectionTestResult>;
  fetchModels(providerId: string): Promise<ModelInfo[]>;
  detectLocal(): Promise<LocalServerInfo[]>;
}

// ------------------------------- tools -------------------------------------

export interface ToolContext {
  /** Absolute real path of the project folder. All file access must stay inside it. */
  workspaceRoot: string;
  toolCallId: string;
  signal: AbortSignal;
  shell: ShellPreference;
  defaultCommandTimeoutMs: number;
  /** Streams live output (commands) to the UI. */
  emitOutput(chunk: string): void;
  /**
   * Asks the user (or the session's policy) to approve a mutation. Resolves with
   * the decision; on `deny` the tool must not act and should return deniedOutcome().
   */
  requestApproval(payload: ApprovalPayload): Promise<ApprovalDecision>;
  getTodos(): TodoItem[];
  setTodos(todos: TodoItem[]): void;
}

export interface ToolOutcome {
  /** Text for the model. Keep it bounded (tools truncate their own output). */
  content: string;
  isError?: boolean;
  display?: ToolDisplay;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface Tool<I = any> {
  name: string;
  /** Written for the model: what it does, when to use it, argument notes. */
  description: string;
  schema: z.ZodType<I>;
  /** true = never needs approval and never changes anything. */
  readOnly: boolean;
  execute(input: I, ctx: ToolContext): Promise<ToolOutcome>;
}

export interface ToolRegistry {
  list(): Tool[];
  get(name: string): Tool | undefined;
  /** JSON-schema specs for the model (derived from the zod schemas, `$schema` stripped). */
  specs(): ToolSpec[];
}

// ------------------------------- stores ------------------------------------

export interface SettingsStore {
  get(): Settings;
  /** Shallow-merges and persists (atomic write). Emits onChange. */
  update(patch: Partial<Settings>): Promise<Settings>;
  onChange(listener: (settings: Settings) => void): () => void;
}

/** API keys, encrypted at rest with Electron safeStorage (DPAPI). Keyed by provider id. */
export interface SecretStore {
  /** false -> OS encryption unavailable; secrets are then held in memory only. */
  isPersistent(): boolean;
  get(id: string): string | null;
  set(id: string, secret: string): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface SessionStore {
  list(): Promise<SessionMeta[]>;
  load(id: string): Promise<Session | null>;
  /** Atomic write; safe to call often. */
  save(session: Session): Promise<void>;
  remove(id: string): Promise<void>;
}

// ------------------------------- agent -------------------------------------

export interface AgentService {
  listSessions(): Promise<SessionMeta[]>;
  createSession(input: { projectPath: string; model?: ModelRef | null }): Promise<SessionSnapshot>;
  /** Snapshot with `replay` stripped from messages. */
  openSession(sessionId: string): Promise<SessionSnapshot>;
  renameSession(sessionId: string, title: string): Promise<void>;
  removeSession(sessionId: string): Promise<void>;
  setModel(sessionId: string, model: ModelRef): Promise<void>;
  setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void>;
  /** Starts the run loop in the background; rejects with AiaError('busy') if one is active. */
  send(sessionId: string, text: string): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  resolveApproval(sessionId: string, approvalId: string, decision: ApprovalDecision): Promise<void>;
  /**
   * Manual context compaction, run in the background like send(). Rejects with
   * AiaError('busy') if a run is active and 'invalid_input' if there is nothing to compact.
   */
  compact(sessionId: string): Promise<void>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
  /** Cancels all runs and flushes pending saves (app quit). */
  dispose(): Promise<void>;
}
