/**
 * The IPC contract between the renderer and the main process.
 *
 * The preload exposes exactly one object, `window.aia: AiaBridge`.
 * `invoke` only accepts channels listed in IPC_INVOKE_CHANNELS; the main process
 * wraps every handler so it always resolves to an IpcResult (never rejects).
 */
import type {
  AppInfo,
  ApprovalDecision,
  ApprovalRequest,
  ChatMessage,
  CommandRule,
  CompactionTrigger,
  ConnectionTestResult,
  ErrorInfo,
  LocalServerInfo,
  ModelInfo,
  ModelRef,
  PermissionMode,
  ProviderConfig,
  ProviderInput,
  RetryNotice,
  RunEndReason,
  SessionMeta,
  SessionSnapshot,
  Settings,
  SettingsPatch,
  TodoItem,
  ToolResultPart,
  UsageTotals,
  UserMessage,
} from './types';

/** Main -> renderer event stream for agent runs. Every event names its session. */
export type AgentEvent = { sessionId: string } & (
  | { type: 'run_started'; runId: string }
  /** Authoritative append to session.messages. An assistant message clears the draft; a tool message clears the liveTools it answers. */
  | { type: 'message_added'; message: ChatMessage }
  | { type: 'draft_started'; messageId: string; model: ModelRef }
  | { type: 'draft_text'; text: string }
  | { type: 'draft_thinking'; text: string }
  | { type: 'draft_tool_call'; index: number; id: string; name: string }
  | { type: 'draft_tool_input'; index: number; delta: string }
  /** The request is being retried: throw the draft away. */
  | { type: 'draft_discarded' }
  | { type: 'retrying'; notice: RetryNotice }
  | { type: 'approval_requested'; approval: ApprovalRequest }
  | { type: 'approval_resolved'; approvalId: string }
  | { type: 'tool_started'; toolCallId: string }
  | { type: 'tool_output'; toolCallId: string; chunk: string }
  | { type: 'tool_finished'; toolCallId: string; result: ToolResultPart }
  | { type: 'todos_updated'; todos: TodoItem[] }
  /** The older part of the context is being summarized. */
  | { type: 'compaction_started'; trigger: CompactionTrigger }
  /**
   * Authoritative insert of a summary message into session.messages, directly
   * before `beforeMessageId` (appended when null). Earlier messages stay in the
   * history but are no longer sent to the model.
   */
  | { type: 'compaction_finished'; message: UserMessage; beforeMessageId: string | null }
  /** Summarization failed or was cancelled; the session is unchanged. */
  | { type: 'compaction_failed'; trigger: CompactionTrigger; error: ErrorInfo }
  /** Any change of session metadata (title, model, usage, mode, rules). */
  | {
      type: 'session_updated';
      meta: SessionMeta;
      usage: UsageTotals;
      contextTokens: number | null;
      permissionMode: PermissionMode;
      commandRules: CommandRule[];
    }
  | { type: 'run_finished'; runId: string; reason: RunEndReason; error?: ErrorInfo }
);

export interface IpcInvokeMap {
  'app:getInfo': { args: []; result: AppInfo };
  'app:openExternal': { args: [url: string]; result: void };

  'settings:get': { args: []; result: Settings };
  'settings:update': { args: [patch: SettingsPatch]; result: Settings };

  'providers:save': { args: [input: ProviderInput]; result: ProviderConfig };
  'providers:remove': { args: [providerId: string]; result: void };
  /** Tests a (possibly unsaved) config. With `id` and `apiKey === undefined` the stored key is used. */
  'providers:test': { args: [input: ProviderInput]; result: ConnectionTestResult };
  /** Refreshes and persists the provider's model list. */
  'providers:fetchModels': { args: [providerId: string]; result: ModelInfo[] };
  'providers:detectLocal': { args: []; result: LocalServerInfo[] };

  /** Native folder picker; null when cancelled. Also records the folder in recentProjects/lastProjectPath. */
  'workspace:pickFolder': { args: []; result: string | null };

  'sessions:list': { args: []; result: SessionMeta[] };
  'sessions:create': { args: [input: { projectPath: string; model?: ModelRef | null }]; result: SessionSnapshot };
  'sessions:open': { args: [sessionId: string]; result: SessionSnapshot };
  'sessions:rename': { args: [sessionId: string, title: string]; result: void };
  'sessions:remove': { args: [sessionId: string]; result: void };
  'sessions:setModel': { args: [sessionId: string, model: ModelRef]; result: void };
  'sessions:setPermissionMode': { args: [sessionId: string, mode: PermissionMode]; result: void };

  /** Starts a run. Resolves as soon as the run is accepted (error `busy` if one is active). */
  'agent:send': { args: [sessionId: string, text: string]; result: void };
  'agent:cancel': { args: [sessionId: string]; result: void };
  'agent:resolveApproval': { args: [sessionId: string, approvalId: string, decision: ApprovalDecision]; result: void };
  /**
   * Summarizes the older part of the conversation now. Runs like an agent run
   * (run_started ... run_finished, cancellable); resolves once it is accepted.
   * Errors: `busy` while a run is active, `invalid_input` when there is nothing to compact.
   */
  'agent:compact': { args: [sessionId: string]; result: void };
}

export interface IpcEventMap {
  'agent:event': AgentEvent;
  'settings:changed': Settings;
}

export type IpcInvokeChannel = keyof IpcInvokeMap;
export type IpcEventChannel = keyof IpcEventMap;

export const IPC_INVOKE_CHANNELS = [
  'app:getInfo',
  'app:openExternal',
  'settings:get',
  'settings:update',
  'providers:save',
  'providers:remove',
  'providers:test',
  'providers:fetchModels',
  'providers:detectLocal',
  'workspace:pickFolder',
  'sessions:list',
  'sessions:create',
  'sessions:open',
  'sessions:rename',
  'sessions:remove',
  'sessions:setModel',
  'sessions:setPermissionMode',
  'agent:send',
  'agent:cancel',
  'agent:resolveApproval',
  'agent:compact',
] as const satisfies readonly IpcInvokeChannel[];

export const IPC_EVENT_CHANNELS = ['agent:event', 'settings:changed'] as const satisfies readonly IpcEventChannel[];

export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: ErrorInfo };

/** What the preload exposes as `window.aia`. */
export interface AiaBridge {
  invoke<K extends IpcInvokeChannel>(
    channel: K,
    ...args: IpcInvokeMap[K]['args']
  ): Promise<IpcResult<IpcInvokeMap[K]['result']>>;
  /** Returns an unsubscribe function. */
  on<K extends IpcEventChannel>(channel: K, listener: (payload: IpcEventMap[K]) => void): () => void;
}
