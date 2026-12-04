/**
 * Domain types shared by the main process, the preload bridge and the renderer.
 *
 * Rules for this folder (src/shared):
 *  - no imports from `electron`, `node:*` or the DOM - plain TypeScript only;
 *  - everything here must be structured-clone friendly (it crosses IPC).
 */

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

export type Language = 'en' | 'ka';
export type ThemePreference = 'system' | 'light' | 'dark';

/** Shell used by the run_command tool. `auto` picks the best available one. */
export type ShellPreference = 'auto' | 'powershell' | 'pwsh' | 'cmd' | 'gitbash';
export type ShellKind = Exclude<ShellPreference, 'auto'>;

/**
 * ask          - every file change and every command needs the user's approval.
 * accept_edits - file changes inside the project are applied automatically;
 *                commands still need approval (unless covered by a command rule).
 */
export type PermissionMode = 'ask' | 'accept_edits';

// ---------------------------------------------------------------------------
// Providers and models
// ---------------------------------------------------------------------------

/** Wire protocol spoken by a provider. */
export type ProviderKind = 'anthropic' | 'openai' | 'ollama';

export type ProviderPresetId =
  | 'anthropic'
  | 'openai'
  | 'openrouter'
  | 'ollama'
  | 'lmstudio'
  | 'gemini'
  | 'groq'
  | 'deepseek'
  | 'mistral'
  | 'xai'
  | 'custom';

/**
 * native - use the provider's function-calling API.
 * prompt - describe tools in the system prompt and parse tool calls from text
 *          (for models without function calling).
 * auto   - start native, fall back to prompt mode when the server reports that
 *          the model does not support tools.
 */
export type ToolMode = 'auto' | 'native' | 'prompt';

export interface ModelInfo {
  id: string;
  label?: string;
  /** Total context window in tokens, when known. */
  contextWindow?: number;
  maxOutputTokens?: number;
  /** false when the server told us the model cannot call tools natively. */
  supportsTools?: boolean;
  source: 'fetched' | 'manual' | 'suggested';
}

/** A configured connection to a model provider. API keys never appear here. */
export interface ProviderConfig {
  id: string;
  preset: ProviderPresetId;
  kind: ProviderKind;
  name: string;
  baseUrl: string;
  /** Whether a key is stored for this provider (the key itself stays in the main process). */
  hasApiKey: boolean;
  /** Last characters of the stored key, for display ("…a1b2"). */
  apiKeyHint: string | null;
  models: ModelInfo[];
  modelsFetchedAt: number | null;
  toolMode: ToolMode;
  /** Context window to request from local servers (Ollama `num_ctx`). null = server default. */
  contextLength: number | null;
  createdAt: number;
}

/** Payload for creating (no id) or updating (with id) a provider. */
export interface ProviderInput {
  id?: string;
  preset: ProviderPresetId;
  /** Only meaningful for the `custom` preset; other presets imply their kind. */
  kind?: ProviderKind;
  name: string;
  baseUrl: string;
  /** undefined = keep the stored key, null = delete it, string = replace it. */
  apiKey?: string | null;
  toolMode?: ToolMode;
  contextLength?: number | null;
  /** Replaces the manual part of the model list when provided. */
  models?: ModelInfo[];
}

export interface ModelRef {
  providerId: string;
  modelId: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  /** Models discovered during the test (empty when the endpoint has no model listing). */
  models: ModelInfo[];
  latencyMs: number;
  error?: ErrorInfo;
}

/** A local model server found by probing well-known ports. */
export interface LocalServerInfo {
  preset: 'ollama' | 'lmstudio';
  baseUrl: string;
  version?: string;
  models: ModelInfo[];
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ErrorCode =
  | 'no_provider'
  | 'no_model'
  | 'no_api_key'
  | 'no_project'
  | 'auth'
  | 'permission'
  | 'rate_limit'
  | 'quota'
  | 'overloaded'
  | 'network'
  | 'timeout'
  | 'model_not_found'
  | 'context_length'
  | 'tools_unsupported'
  | 'invalid_request'
  | 'server'
  | 'refusal'
  | 'cancelled'
  | 'busy'
  | 'not_found'
  | 'invalid_input'
  | 'storage'
  | 'unknown';

/** Serializable error. `message` is raw technical English; the UI localizes by `code`. */
export interface ErrorInfo {
  code: ErrorCode;
  message: string;
  /** HTTP status when the error came from a provider. */
  status?: number;
  /** Extra technical detail (response body excerpt, request id...). */
  detail?: string;
  retryable?: boolean;
}

// ---------------------------------------------------------------------------
// Conversation
// ---------------------------------------------------------------------------

export interface TextPart {
  type: 'text';
  text: string;
}

/** Model reasoning shown (collapsed) in the UI. Purely informational. */
export interface ThinkingPart {
  type: 'thinking';
  text: string;
}

export interface ToolCallPart {
  type: 'tool_call';
  id: string;
  name: string;
  /** Parsed arguments. `{}` when the model produced unusable JSON (see inputError). */
  input: Record<string, unknown>;
  /**
   * Set when the arguments could not be parsed. Such a call is never executed;
   * it is answered with an error result so the model can try again.
   */
  inputError?: string;
}

export type AssistantPart = TextPart | ThinkingPart | ToolCallPart;

export type StopReason =
  | 'end' // the model finished its turn
  | 'tool_use' // the model wants tool results
  | 'max_tokens' // output limit hit (the turn may be truncated)
  | 'refusal' // the provider declined to answer
  | 'cancelled' // the user stopped the run
  | 'error'; // the request failed (see AssistantMessage.error)

export interface Usage {
  /** Total prompt tokens for the request, including cached ones. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface UserMessage {
  id: string;
  role: 'user';
  createdAt: number;
  text: string;
  /**
   * `summary` marks a compaction boundary: the text is a summary of everything
   * before it, and only this message and later ones are sent to the model.
   */
  kind?: 'summary';
  /** Present on summaries written by context compaction. */
  compaction?: CompactionInfo;
}

/** auto - threshold reached; manual - user action; overflow - the provider reported a too-long context. */
export type CompactionTrigger = 'auto' | 'manual' | 'overflow';

export interface CompactionInfo {
  trigger: CompactionTrigger;
  /** Estimated context size (tokens) before and after compaction. */
  tokensBefore: number;
  tokensAfter: number;
  /** Number of messages newly replaced by the summary (an earlier summary not counted). */
  summarizedCount: number;
  /**
   * Last message that existed when the summary was made. Token usage reported
   * on messages up to this one predates the compaction and is not trusted.
   */
  lastMessageId: string | null;
}

export type CompactionState =
  | { status: 'running'; trigger: CompactionTrigger }
  | { status: 'failed'; trigger: CompactionTrigger; error: ErrorInfo };

/**
 * Provider-native data needed to replay an assistant turn exactly as it was
 * produced (e.g. Anthropic content blocks carrying thinking signatures).
 * Opaque to everything except the provider adapter that created it.
 * Stripped before a session is sent to the renderer.
 */
export interface ProviderReplay {
  kind: ProviderKind;
  model: string;
  data: unknown;
}

export interface AssistantMessage {
  id: string;
  role: 'assistant';
  createdAt: number;
  parts: AssistantPart[];
  model: ModelRef;
  stopReason: StopReason;
  usage?: Usage;
  /** Present when the request failed; `parts` then holds whatever arrived before the failure. */
  error?: ErrorInfo;
  replay?: ProviderReplay;
}

/**
 * Results for ALL tool calls of the assistant message directly before it,
 * in the same order. Invariant: every executed-or-rejected tool call of a
 * persisted assistant message has exactly one result here.
 */
export interface ToolMessage {
  id: string;
  role: 'tool';
  createdAt: number;
  results: ToolResultPart[];
}

export type ChatMessage = UserMessage | AssistantMessage | ToolMessage;

export interface ToolResultPart {
  toolCallId: string;
  toolName: string;
  /** Text sent back to the model. */
  content: string;
  isError: boolean;
  /** Structured data for rendering the result (never sent to the model). */
  display?: ToolDisplay;
  durationMs?: number;
}

// ---------------------------------------------------------------------------
// Tool result rendering
// ---------------------------------------------------------------------------

export interface DiffLine {
  type: 'context' | 'add' | 'del';
  text: string;
  /** 1-based line numbers; absent on the side where the line does not exist. */
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileDiff {
  /** Path relative to the project root, with forward slashes. */
  path: string;
  isNew: boolean;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  /** true when the diff was too large and hunks were cut. */
  truncated: boolean;
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed';

export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
}

export type ToolDisplay =
  | { kind: 'file_read'; path: string; startLine: number; endLine: number; totalLines: number }
  | { kind: 'file_change'; diff: FileDiff }
  | {
      kind: 'command';
      command: string;
      cwd: string;
      shell: ShellKind;
      /** Combined stdout+stderr as shown to the user (ANSI stripped, possibly truncated). */
      output: string;
      exitCode: number | null;
      timedOut: boolean;
      durationMs: number;
    }
  | { kind: 'list'; path: string; entries: number; truncated: boolean }
  | { kind: 'search'; pattern: string; matches: number; files: number; truncated: boolean }
  | { kind: 'todos'; todos: TodoItem[] };

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

/**
 * A remembered "always allow" rule for commands (session scoped).
 * exact  - the command string must match exactly (after trimming).
 * prefix - the command must start with `prefix` followed by end-of-string or a
 *          space, AND must contain no shell control operators.
 */
export type CommandRule = { type: 'exact'; command: string } | { type: 'prefix'; prefix: string };

interface ApprovalBase {
  id: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  createdAt: number;
}

export interface CommandApproval extends ApprovalBase {
  kind: 'command';
  command: string;
  cwd: string;
  shell: ShellKind;
  timeoutMs: number;
  /** Rule offered by the "always allow" button; null when the command is too complex to generalize. */
  suggestedRule: CommandRule | null;
}

export interface FileChangeApproval extends ApprovalBase {
  kind: 'file_change';
  diff: FileDiff;
}

export type ApprovalRequest = CommandApproval | FileChangeApproval;

/** What a tool passes to ToolContext.requestApproval (ids are filled in by the agent). */
export type ApprovalPayload =
  | Omit<CommandApproval, keyof ApprovalBase>
  | Omit<FileChangeApproval, keyof ApprovalBase>;

export type ApprovalDecision =
  | { type: 'allow' }
  /**
   * Allow and remember. For commands `rule` is stored in the session;
   * for file changes the session switches to `accept_edits`.
   */
  | { type: 'allow_always'; rule?: CommandRule }
  /** `reason` (optional, typed by the user) is passed to the model. */
  | { type: 'deny'; reason?: string };

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface SessionMeta {
  id: string;
  title: string;
  /** Absolute path of the project folder this chat works in. */
  projectPath: string;
  createdAt: number;
  updatedAt: number;
  model: ModelRef | null;
  messageCount: number;
}

export interface Session extends SessionMeta {
  messages: ChatMessage[];
  todos: TodoItem[];
  permissionMode: PermissionMode;
  commandRules: CommandRule[];
  usage: UsageTotals;
  /** Prompt size (tokens) of the most recent request - drives the context meter. */
  contextTokens: number | null;
}

/** In-progress assistant turn, rebuilt from draft events (see shared/draft.ts). */
export interface AssistantDraft {
  messageId: string;
  model: ModelRef;
  parts: DraftPart[];
}

export type DraftPart =
  | TextPart
  | ThinkingPart
  | { type: 'tool_call'; index: number; id: string; name: string; inputText: string };

export type LiveToolStatus = 'awaiting_approval' | 'running';

export interface LiveTool {
  toolCallId: string;
  status: LiveToolStatus;
  /** Live output (commands); capped by the producer. */
  output: string;
  /** Result once finished but before the tool message is committed. */
  result?: ToolResultPart;
}

export type RunEndReason = 'completed' | 'cancelled' | 'error' | 'max_steps';

export interface RetryNotice {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  error: ErrorInfo;
}

/** Transient (non-persisted) state of a session's agent run. */
export interface RunState {
  running: boolean;
  runId: string | null;
  draft: AssistantDraft | null;
  pendingApprovals: ApprovalRequest[];
  /** Keyed by toolCallId. */
  liveTools: Record<string, LiveTool>;
  retry: RetryNotice | null;
  /** Why the last run ended (null while running or before any run). */
  lastEnd: { reason: RunEndReason; error?: ErrorInfo } | null;
  /** Context compaction in progress, or the last one that failed (cleared by the next run). */
  compaction: CompactionState | null;
}

export interface SessionSnapshot {
  session: Session;
  run: RunState;
}

// ---------------------------------------------------------------------------
// Settings and app info
// ---------------------------------------------------------------------------

export interface Settings {
  schemaVersion: 1;
  language: Language;
  theme: ThemePreference;
  providers: ProviderConfig[];
  defaultModel: ModelRef | null;
  shell: ShellPreference;
  /** Default timeout for run_command, seconds. */
  commandTimeoutSec: number;
  /** Maximum model round-trips in one run before the agent pauses. */
  maxSteps: number;
  defaultPermissionMode: PermissionMode;
  /** Extra instructions appended to the system prompt for every chat. */
  customInstructions: string;
  /** Summarize older messages automatically when the context gets full. */
  autoCompact: boolean;
  /** Share of the model's context window (percent) that triggers automatic compaction. */
  compactThresholdPct: number;
  recentProjects: string[];
  lastProjectPath: string | null;
  onboarded: boolean;
}

/** Fields the renderer may change directly. Providers are managed through their own calls. */
export type SettingsPatch = Partial<
  Pick<
    Settings,
    | 'language'
    | 'theme'
    | 'defaultModel'
    | 'shell'
    | 'commandTimeoutSec'
    | 'maxSteps'
    | 'defaultPermissionMode'
    | 'customInstructions'
    | 'autoCompact'
    | 'compactThresholdPct'
    | 'lastProjectPath'
    | 'onboarded'
  >
>;

export interface AppInfo {
  version: string;
  platform: string;
  /** OS UI locale, e.g. "ka-GE". */
  locale: string;
  /** false when the OS cannot encrypt secrets; keys are then kept in memory only. */
  secureStorage: boolean;
  /** Shells detected on this machine, best first. */
  shells: ShellKind[];
  /** true in automated tests (disables native dialogs etc.). */
  e2e: boolean;
}
