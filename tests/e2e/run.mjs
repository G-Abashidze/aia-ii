// End-to-end tests: drives the built Electron app (out/) with Playwright
// against the scriptable mock LLM server (mockLlm.mjs).
//
//   npx electron-vite build && node tests/e2e/run.mjs
//
// Exits non-zero when a scenario fails. Screenshots go to test-results/.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { startMockLlm } from './mockLlm.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const shotsDir = join(root, 'test-results');
mkdirSync(shotsDir, { recursive: true });

if (!existsSync(join(root, 'out', 'main', 'index.js'))) {
  console.error('out/ is missing - run `npx electron-vite build` first.');
  process.exit(2);
}

const API_KEY = 'sk-e2e-Zq7SECRETkey-4815162342';
const ANTHROPIC_KEY = 'sk-ant-e2e-SECRET-9988776655';
const NOTES = 'alpha line\nsecond line\n';
const WRITE_CONTENT = 'Hello from AIA\nგამარჯობა, სამყარო\n';
const DENY_REASON = 'ნუ შეცვლი ამ ფაილს - keep notes';
const MARKDOWN = [
  '## სათაური',
  '',
  'ეს არის **მუქი** ტექსტი და `inline code`.',
  '',
  '```js',
  "console.log('hi from code');",
  '```',
  '',
  '- პირველი',
  '- მეორე',
].join('\n');

// ---------------------------------------------------------------------------
// Mock scenarios (keyed by [[marker]] in the user's message)
// ---------------------------------------------------------------------------

/** When true, summarization (compaction) requests fail. */
let failSummaries = false;

const scenarios = {
  default: () => ({ text: 'OK.' }),
  plain: () => ({ text: MARKDOWN }),
  multi: ({ step }) => {
    switch (step) {
      case 0:
        return {
          text: 'Planning the work.',
          toolCalls: [
            {
              name: 'todo_write',
              args: {
                todos: [
                  { content: 'Read notes.txt', status: 'in_progress' },
                  { content: 'Write out/hello.txt', status: 'pending' },
                  { content: 'Run a command', status: 'pending' },
                ],
              },
            },
          ],
        };
      case 1:
        return { toolCalls: [{ name: 'read_file', args: { path: 'notes.txt' } }] };
      case 2:
        return { text: 'Creating the file.', toolCalls: [{ name: 'write_file', args: { path: 'out/hello.txt', content: WRITE_CONTENT } }] };
      case 3:
        return { toolCalls: [{ name: 'edit_file', args: { path: 'notes.txt', old_string: 'alpha', new_string: 'omega' } }] };
      case 4:
        return { toolCalls: [{ name: 'run_command', args: { command: 'echo გამარჯობა' } }] };
      default:
        return { text: 'ყველაფერი მზადაა. **Done**: file written, edit skipped, command ran.' };
    }
  },
  always: ({ step }) => (step === 0 ? { toolCalls: [{ name: 'run_command', args: { command: 'echo always-ok' } }] } : { text: 'Command finished.' }),
  autoedit: ({ step }) =>
    step === 0 ? { toolCalls: [{ name: 'write_file', args: { path: 'auto.txt', content: 'auto edit\n' } }] } : { text: 'Auto edit done.' },
  slow: () => ({ text: 'ნელი პასუხი '.repeat(200), chunk: 3, delayMs: 120 }),
  err401: () => ({ status: 401, body: { error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } } }),
  retry: ({ state }) => {
    state.n = (state.n ?? 0) + 1;
    if (state.n === 1) {
      return { status: 429, headers: { 'retry-after': '3' }, body: { error: { message: 'Rate limit reached', type: 'rate_limit_error' } } };
    }
    if (state.n === 2) return { status: 500, body: { error: { message: 'Internal server error', type: 'server_error' } } };
    return { text: 'Recovered after retries.' };
  },
  ollamatools: ({ step }) =>
    step === 0
      ? { rejectTools: true, text: 'Let me read it.', toolCalls: [{ name: 'read_file', args: { path: 'notes.txt' } }] }
      : { rejectTools: true, text: 'The notes start with alpha (prompt mode).' },
  anth: ({ step }) =>
    step === 0
      ? { thinking: 'I should read the notes.', text: 'Reading notes.', toolCalls: [{ name: 'read_file', args: { path: 'notes.txt' } }] }
      : { text: 'Anthropic adapter: notes read.' },
  // Reports a nearly full context (mock-gpt has a 32768-token window).
  bigctx: () => ({ text: 'A long answer that filled most of the context.', usage: { input: 30_000, output: 80 } }),
  // Context-compaction (summarization) requests.
  summary: ({ state }) => {
    if (failSummaries) return { status: 400, body: { error: { message: 'Mock summarization failure', type: 'invalid_request_error' } } };
    state.n = (state.n ?? 0) + 1;
    return {
      text: `## Goal\nSUMMARY-MOCK #${state.n}: the user asked several questions.\n\n## Files\n- \`notes.txt\` – read, unchanged\n\n## Next step\nAnswer the latest question.`,
    };
  },
  approvalshot: ({ step }) =>
    step === 0
      ? {
          text: 'Updating the notes file.',
          toolCalls: [{ name: 'write_file', args: { path: 'notes.txt', content: 'alpha line\nsecond line - edited\nthird line ✓\n' } }],
        }
      : { text: 'Understood, leaving it unchanged.' },
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const results = [];
const tmp = mkdtempSync(join(tmpdir(), 'aia-e2e-'));
const profile = join(tmp, 'profile');
const project = join(tmp, 'project');
mkdirSync(profile, { recursive: true });
mkdirSync(project, { recursive: true });
writeFileSync(join(project, 'notes.txt'), NOTES);

const mock = await startMockLlm({ scenarios, log: !!process.env.E2E_VERBOSE });
let app = null;
let win = null;
const pageErrors = [];

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function launch(profileDir, { pick = project } = {}) {
  const a = await electron.launch({
    args: ['.'],
    cwd: root,
    env: { ...process.env, AIA_USER_DATA_DIR: profileDir, AIA_E2E: '1', AIA_E2E_PICK_FOLDER: pick },
  });
  a.process().stdout?.on('data', (d) => process.env.E2E_VERBOSE && process.stdout.write(`[main] ${d}`));
  a.process().stderr?.on('data', (d) => {
    const s = String(d);
    if (/error|exception/i.test(s) && !/DevTools|GPU|gpu_|Autofill/i.test(s)) pageErrors.push(`[main] ${s.trim()}`);
  });
  const w = await a.firstWindow();
  w.on('pageerror', (e) => pageErrors.push(`[renderer] ${e.message}`));
  w.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(`[console] ${m.text()}`);
  });
  await w.setViewportSize({ width: 1280, height: 820 }).catch(() => undefined);
  // No fade-in animations: screenshots must show final colors.
  await w.emulateMedia({ reducedMotion: 'reduce' }).catch(() => undefined);
  await w.waitForSelector('#root *', { timeout: 30_000 });
  return { a, w };
}

async function shot(name) {
  const path = join(shotsDir, `${name}.png`);
  await win.screenshot({ path });
  return path;
}

async function scenario(name, fn) {
  const started = Date.now();
  process.stdout.write(`- ${name} ... `);
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  } catch (err) {
    results.push({ name, ok: false, error: err });
    console.log('FAILED');
    console.log(`    ${String(err?.stack ?? err).split('\n').slice(0, 6).join('\n    ')}`);
    if (win) await shot(`FAIL-${name.replace(/[^\w-]+/g, '_')}`).catch(() => undefined);
  }
}

const tid = (id) => `[data-testid="${id}"]`;

async function invoke(channel, ...args) {
  return win.evaluate(([c, a]) => window.aia.invoke(c, ...a), [channel, args]);
}

async function waitIdle(timeout = 30_000) {
  await win.waitForSelector(tid('composer-send'), { timeout });
}

async function send(text) {
  await win.fill(tid('composer-input'), text);
  await win.click(tid('composer-send'));
  // The run is active once the stop button appears (or it may already have finished).
  await win.waitForFunction(
    () => document.querySelector('[data-testid="composer-stop"]') || document.querySelectorAll('[data-testid="message-user"]').length > 0,
    null,
    { timeout: 10_000 },
  );
}

async function lastAssistantText() {
  return win.evaluate(() => {
    const all = document.querySelectorAll('[data-testid="message-assistant"]');
    return all.length ? all[all.length - 1].innerText : '';
  });
}

async function newChat() {
  await win.click(tid('new-chat'));
  await win.waitForSelector(tid('new-chat-intro'));
}

/** Fails when an i18n key (e.g. "chat.placeholder") is rendered instead of text. */
async function assertNoRawKeys(where) {
  const leaked = await win.evaluate(() => {
    const re = /\b(?:app|chat|composer|tool|approval|providers|settings|onboarding|sidebar|error|empty|common|tasks|about|diff|toast)\.[a-zA-Z][\w.]*\b/g;
    const text = document.body.innerText;
    const attrs = [...document.querySelectorAll('[title],[aria-label],[placeholder]')]
      .map((e) => `${e.getAttribute('title') ?? ''} ${e.getAttribute('aria-label') ?? ''} ${e.getAttribute('placeholder') ?? ''}`)
      .join(' ');
    return [...`${text} ${attrs}`.matchAll(re)].map((m) => m[0]).filter((k) => !/\.(?:txt|md|js|ts|json|com|ai|org)$/.test(k));
  });
  assert(leaked.length === 0, `raw i18n keys in ${where}: ${[...new Set(leaked)].join(', ')}`);
}

async function setLanguageAndTheme(lang, theme) {
  await win.click(tid('open-settings'));
  await win.click(tid('settings-tab-general'));
  await win.click(tid(`language-${lang}`));
  await win.click(`${tid('theme')} [data-value="${theme}"]`);
  await win.waitForFunction(([l, th]) => document.documentElement.lang === l && document.documentElement.dataset.theme === th, [lang, theme]);
  await win.keyboard.press('Escape');
  await win.waitForSelector(tid('settings-dialog'), { state: 'detached' });
}

async function openSessionByTitle(fragment) {
  const items = win.locator(tid('session-item'), { hasText: fragment });
  await items.first().locator('.session-btn').click();
  await win.waitForSelector(tid('message-user'));
}

function findInDir(dir, needle) {
  const hits = [];
  const variants = [Buffer.from(needle, 'utf8'), Buffer.from(needle, 'utf16le')];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size < 50 * 1024 * 1024) {
        const buf = readFileSync(p);
        if (variants.some((v) => buf.includes(v))) hits.push(p);
      }
    }
  };
  walk(dir);
  return hits;
}

async function addProviderViaSettings({ preset, name, baseUrl, apiKey }) {
  await win.click(tid('open-settings'));
  await win.click(tid('settings-tab-providers'));
  await win.click(tid('provider-add'));
  await win.click(tid(`preset-${preset}`));
  if (name) await win.fill(tid('provider-name'), name);
  await win.fill(tid('provider-base-url'), baseUrl);
  if (apiKey) await win.fill(tid('provider-api-key'), apiKey);
  await win.click(tid('provider-test'));
  await win.waitForSelector(`${tid('provider-test-result')} .test-ok`, { timeout: 15_000 });
  await win.click(tid('provider-save'));
  await win.waitForSelector(tid('models-editor'), { timeout: 15_000 });
  await win.keyboard.press('Escape');
  await win.waitForSelector(tid('settings-dialog'), { state: 'detached' });
}

async function pickModel(modelId) {
  await win.click(tid('model-picker'));
  await win.click(`${tid('model-option')}[data-model-id="${modelId}"]`);
  await win.waitForFunction((m) => document.querySelector('[data-testid="model-picker"]')?.textContent?.includes(m), modelId);
}

/** Watches for approval cards until the run is idle; returns how many were seen. */
async function countApprovalsUntilIdle(timeout = 30_000) {
  return win.evaluate(async (ms) => {
    const end = Date.now() + ms;
    let seen = 0;
    await new Promise((r) => setTimeout(r, 300));
    while (Date.now() < end) {
      if (document.querySelector('[data-testid="approval-card"]')) seen++;
      if (document.querySelector('[data-testid="composer-send"]') && !document.querySelector('[data-testid="message-draft"]')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return seen;
  }, timeout);
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

try {
  ({ a: app, w: win } = await launch(profile));

  await scenario('onboarding (Georgian) + custom OpenAI-compatible provider + project', async () => {
    await win.waitForSelector(tid('onboarding-step-language'));
    await win.click(tid('onboarding-lang-ka'));
    await win.waitForFunction(() => document.documentElement.lang === 'ka');
    await shot('ka-onboarding-language');
    await assertNoRawKeys('onboarding language');
    await win.click(tid('onboarding-next'));
    await win.waitForSelector(tid('onboarding-step-provider'));
    await win.waitForSelector(tid('preset-custom'));
    await shot('ka-onboarding-provider');
    await win.click(tid('preset-custom'));
    await win.fill(tid('provider-name'), 'Mock OpenAI');
    await win.fill(tid('provider-base-url'), `${mock.url}/v1`);
    await win.fill(tid('provider-api-key'), API_KEY);
    await win.click(tid('provider-test'));
    await win.waitForSelector(`${tid('provider-test-result')} .test-ok`, { timeout: 15_000 });
    const testText = await win.innerText(tid('provider-test-result'));
    assert(/1/.test(testText), `test result mentions the model count: ${testText}`);
    await shot('ka-onboarding-provider-form');
    const modelsReq = mock.requests.find((r) => r.method === 'GET' && r.path === '/v1/models');
    assert(modelsReq, 'mock received GET /v1/models');
    assert(modelsReq.headers.authorization === `Bearer ${API_KEY}`, `API key sent as bearer (got ${modelsReq.headers.authorization})`);
    await win.click(tid('provider-save'));
    await win.waitForSelector(tid('onboarding-provider-ready'), { timeout: 15_000 });
    const settings = await invoke('settings:get');
    assert(settings.ok, 'settings:get ok');
    const p = settings.value.providers[0];
    assert(p && p.hasApiKey && p.models.some((m) => m.id === 'mock-gpt'), `models fetched: ${JSON.stringify(p?.models)}`);
    assert(settings.value.defaultModel?.modelId === 'mock-gpt', 'default model set to the fetched model');
    await win.click(tid('onboarding-next'));
    await win.waitForSelector(tid('onboarding-step-project'));
    await win.click(tid('onboarding-choose-folder'));
    await win.waitForSelector(tid('onboarding-project-path'));
    await shot('ka-onboarding-project');
    await assertNoRawKeys('onboarding project');
    await win.click(tid('onboarding-finish'));
    await win.waitForSelector(tid('app-shell'));
    await win.waitForSelector(tid('new-chat-intro'));
    await assertNoRawKeys('new chat');
  });

  await scenario('plain streamed answer with markdown + code block', async () => {
    await send('Explain [[plain]]');
    await waitIdle();
    const msg = win.locator(tid('message-assistant')).last();
    await msg.locator('h2', { hasText: 'სათაური' }).waitFor();
    assert((await msg.locator('strong').innerText()) === 'მუქი', 'bold text rendered');
    assert((await msg.locator('pre code').innerText()).includes("console.log('hi from code')"), 'code block rendered');
    assert((await msg.locator('li').count()) === 2, 'list rendered');
    const req = mock.chats('plain')[0];
    assert(req.headers.authorization === `Bearer ${API_KEY}`, 'chat request carries the API key');
    assert(Array.isArray(req.body.tools) && req.body.tools.length > 5, 'native tools sent');
    assert(req.body.stream === true, 'stream requested');
    await shot('ka-chat-markdown');
  });

  await scenario('multi-step task: todos, read, write (allow), edit (deny + reason), command (allow)', async () => {
    await newChat();
    await send('Do the full task please [[multi]]');
    // write_file approval with diff
    const writeCard = win.locator(`${tid('approval-card')}[data-kind="file_change"]`);
    await writeCard.waitFor({ timeout: 20_000 });
    const cardText = await writeCard.innerText();
    assert(cardText.includes('out/hello.txt') && cardText.includes('Hello from AIA'), `approval shows path + diff: ${cardText.slice(0, 200)}`);
    await win.waitForSelector(tid('tasks-strip'));
    await shot('ka-approval-file');
    assert(!existsSync(join(project, 'out', 'hello.txt')), 'file not written before approval');
    await writeCard.locator(tid('approval-allow')).click();
    // edit_file approval -> deny with reason
    const editCard = win.locator(`${tid('approval-card')}[data-kind="file_change"]`, { hasText: 'notes.txt' });
    await editCard.waitFor({ timeout: 20_000 });
    assert(readFileSync(join(project, 'out', 'hello.txt'), 'utf8') === WRITE_CONTENT, 'written file has exact content');
    await editCard.locator('.link-btn').click();
    await editCard.locator(tid('approval-reason')).fill(DENY_REASON);
    await editCard.locator(tid('approval-deny')).click();
    // run_command approval
    const cmdCard = win.locator(`${tid('approval-card')}[data-kind="command"]`);
    await cmdCard.waitFor({ timeout: 20_000 });
    assert((await cmdCard.locator(tid('approval-command')).innerText()).includes('echo გამარჯობა'), 'command shown');
    await shot('ka-approval-command');
    await cmdCard.locator(tid('approval-allow')).click();
    await waitIdle(60_000);
    const finalText = await lastAssistantText();
    assert(finalText.includes('ყველაფერი მზადაა'), `final answer shown: ${finalText}`);
    assert(readFileSync(join(project, 'notes.txt'), 'utf8') === NOTES, 'notes.txt unchanged after deny');

    const cards = await win.$$eval(tid('tool-card'), (els) => els.map((e) => ({ tool: e.dataset.tool, status: e.dataset.status })));
    const order = cards.map((c) => c.tool).join(',');
    assert(order === 'todo_write,read_file,write_file,edit_file,run_command', `tool card order: ${order}`);
    const status = Object.fromEntries(cards.map((c) => [c.tool, c.status]));
    assert(status.edit_file === 'error', `denied edit shows error status (${status.edit_file})`);
    for (const t of ['todo_write', 'read_file', 'write_file', 'run_command']) assert(status[t] === 'done', `${t} done (${status[t]})`);

    // Command output incl. Georgian text and exit code 0
    const cmdToolCard = win.locator(`${tid('tool-card')}[data-tool="run_command"]`);
    if (!(await cmdToolCard.locator('.tool-body').count())) await cmdToolCard.locator('.tool-summary').click();
    const cmdOut = await cmdToolCard.innerText();
    assert(cmdOut.includes('გამარჯობა'), `command output has Georgian text: ${cmdOut}`);
    assert(/\b0\b/.test(await cmdToolCard.locator('.tool-summary').innerText()), 'exit code 0 shown');

    // What reached the model
    const chats = mock.chats('multi');
    assert(chats.length === 6, `6 model requests (got ${chats.length})`);
    const toolMsgs = (i) => chats[i].body.messages.filter((m) => m.role === 'tool');
    assert(toolMsgs(2).some((m) => m.content.includes('alpha line')), 'read_file result reached the model');
    assert(toolMsgs(4).some((m) => m.content.includes(DENY_REASON)), 'deny reason reached the model');
    const cmdResult = toolMsgs(5).at(-1)?.content ?? '';
    assert(cmdResult.includes('გამარჯობა') && cmdResult.includes('Exit code 0'), `command result reached the model: ${cmdResult}`);
    // assistant tool_calls are replayed with ids matching the tool results
    const lastBody = chats[5].body.messages;
    const callIds = lastBody.filter((m) => m.role === 'assistant').flatMap((m) => (m.tool_calls ?? []).map((c) => c.id));
    const resultIds = lastBody.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    assert(JSON.stringify(callIds) === JSON.stringify(resultIds), 'tool_call ids match tool results');

    // Expanded diff for the screenshot
    const writeToolCard = win.locator(`${tid('tool-card')}[data-tool="write_file"]`);
    if (!(await writeToolCard.locator('.tool-body').count())) await writeToolCard.locator('.tool-summary').click();
    await writeToolCard.locator('.tool-body').waitFor();
    await writeToolCard.scrollIntoViewIfNeeded();
    await shot('ka-chat-tools-diff');
    await assertNoRawKeys('chat with tools');
  });

  await scenario('"always allow" a command, then auto-accept edits', async () => {
    await newChat();
    await send('run it [[always]]');
    const card = win.locator(`${tid('approval-card')}[data-kind="command"]`);
    await card.waitFor({ timeout: 20_000 });
    await card.locator(tid('approval-always')).click();
    await waitIdle();
    await send('run it again [[always]]');
    const seen = await countApprovalsUntilIdle();
    await waitIdle();
    assert(seen === 0, `no approval card for an always-allowed command (seen ${seen})`);
    const cmdCards = await win.$$eval(`${tid('tool-card')}[data-tool="run_command"]`, (els) => els.map((e) => e.dataset.status));
    assert(cmdCards.length === 2 && cmdCards.every((s) => s === 'done'), `both commands ran: ${cmdCards}`);

    await win.click(tid('permission-mode-accept_edits'));
    await send('write it [[autoedit]]');
    const seen2 = await countApprovalsUntilIdle();
    await waitIdle();
    assert(seen2 === 0, `no approval card in accept-edits mode (seen ${seen2})`);
    assert(readFileSync(join(project, 'auto.txt'), 'utf8') === 'auto edit\n', 'auto.txt written');
    const sid = await win.evaluate(() => document.querySelector('[data-testid="session-item"].is-active')?.getAttribute('data-session-id'));
    const snap = await invoke('sessions:open', sid);
    assert(snap.value.session.permissionMode === 'accept_edits', 'session permission mode persisted');
    assert(snap.value.session.commandRules.length === 1, `command rule stored: ${JSON.stringify(snap.value.session.commandRules)}`);
  });

  await scenario('stop during a slow stream', async () => {
    await newChat();
    await send('tell me slowly [[slow]]');
    await win.waitForFunction(() => (document.querySelector('[data-testid="message-draft"]')?.textContent ?? '').includes('ნელი'), null, {
      timeout: 15_000,
    });
    await win.click(tid('composer-stop'));
    await waitIdle(10_000);
    const sid = await win.evaluate(() => document.querySelector('[data-testid="session-item"].is-active')?.getAttribute('data-session-id'));
    const snap = await invoke('sessions:open', sid);
    assert(snap.value.run.lastEnd?.reason === 'cancelled', `run ended as cancelled: ${JSON.stringify(snap.value.run.lastEnd)}`);
    assert(!snap.value.run.running, 'run not running');
    const partial = snap.value.session.messages.find((m) => m.role === 'assistant');
    assert(partial && partial.stopReason === 'cancelled', 'partial assistant message kept as cancelled');
    await shot('ka-stopped');
    await send('and now quickly [[plain]]');
    await waitIdle();
    assert((await lastAssistantText()).includes('სათაური'), 'new message works after stop');
  });

  await scenario('provider errors: 401, 429 + 500 retried', async () => {
    await newChat();
    await send('fail [[err401]]');
    await waitIdle();
    const err = win.locator(`${tid('error-block')}[data-code="auth"]`);
    await err.waitFor();
    const errText = await err.innerText();
    assert(/[ა-ჿ]/.test(errText), `auth error is localized: ${errText}`);
    await shot('ka-error-auth');
    await send('retry please [[retry]]');
    await win.waitForSelector(tid('retry-notice'), { timeout: 10_000 });
    await shot('ka-retry-notice');
    await waitIdle(30_000);
    assert((await lastAssistantText()).includes('Recovered after retries'), 'answer after retries');
    assert(mock.chats('retry').length === 3, `3 attempts (got ${mock.chats('retry').length})`);
    await send('still usable [[plain]]');
    await waitIdle();
    assert((await lastAssistantText()).includes('სათაური'), 'app usable after errors');
  });

  await scenario('Ollama adapter: tools rejected -> prompt-mode fallback', async () => {
    await addProviderViaSettings({ preset: 'ollama', baseUrl: `${mock.url}/ollama` });
    await newChat();
    await pickModel('mock-llama');
    await send('read notes [[ollamatools]]');
    await waitIdle(30_000);
    const text = await lastAssistantText();
    assert(text.includes('prompt mode'), `final prompt-mode answer: ${text}`);
    assert(!text.includes('<tool_call>'), 'tool-call markup hidden');
    const card = win.locator(`${tid('tool-card')}[data-tool="read_file"]`);
    assert((await card.getAttribute('data-status')) === 'done', 'read_file ran in prompt mode');
    const chats = mock.chats('ollamatools');
    assert(chats.every((r) => r.protocol === 'ollama'), 'requests went to /api/chat');
    assert(Array.isArray(chats[0].body.tools), 'first request tried native tools');
    const promptReqs = chats.filter((r) => !r.body.tools);
    assert(promptReqs.length === 2, `two prompt-mode requests (got ${promptReqs.length})`);
    assert(promptReqs[0].body.messages[0].content.includes('<tool_call>'), 'tool manual in system prompt');
    const lastUser = promptReqs[1].body.messages.filter((m) => m.role === 'user').at(-1);
    assert(lastUser.content.includes('<tool_response') && lastUser.content.includes('alpha line'), 'tool result sent as <tool_response>');
  });

  await scenario('Anthropic adapter with a tool call and content-block replay', async () => {
    await addProviderViaSettings({ preset: 'anthropic', name: 'Mock Anthropic', baseUrl: `${mock.url}/anthropic`, apiKey: ANTHROPIC_KEY });
    await newChat();
    await pickModel('claude-mock-1');
    await send('read with claude [[anth]]');
    await waitIdle(30_000);
    assert((await lastAssistantText()).includes('Anthropic adapter: notes read.'), 'final anthropic answer');
    const chats = mock.chats('anth');
    assert(chats.length === 2, `2 requests (got ${chats.length})`);
    // SDK 1.16 sends the API key as `Authorization: Bearer` (older SDKs used x-api-key).
    const h = chats[0].headers;
    assert(h['x-api-key'] === ANTHROPIC_KEY || h.authorization === `Bearer ${ANTHROPIC_KEY}`, `API key header sent: ${JSON.stringify(h)}`);
    assert(!!h['anthropic-version'], 'anthropic-version header sent');
    assert(chats[0].path === '/anthropic/v1/messages', `path ${chats[0].path}`);
    const msgs = chats[1].body.messages;
    const asst = msgs.find((m) => m.role === 'assistant');
    const types = asst.content.map((b) => b.type).join(',');
    assert(types === 'thinking,text,tool_use', `assistant replayed verbatim: ${types}`);
    assert(asst.content[0].signature === 'sig-mock-123', 'thinking signature replayed');
    const toolUse = asst.content[2];
    const resultMsg = msgs.at(-1);
    assert(resultMsg.role === 'user' && resultMsg.content[0].type === 'tool_result' && resultMsg.content[0].tool_use_id === toolUse.id, 'tool_result answers tool_use');
    assert(String(resultMsg.content[0].content).includes('alpha line'), 'file content in tool_result');
  });

  await scenario('context compaction: automatic, manual button, settings toggle', async () => {
    await newChat();
    await pickModel('mock-gpt');
    await send('ALPHA-OLD first question [[bigctx]]');
    await waitIdle();
    await win.waitForSelector(`${tid('context-meter')}.is-danger`);
    assert(await win.locator(tid('compact-context')).isDisabled(), 'compact button disabled with a single exchange');
    const summaries0 = mock.chats('summary').length;

    // Automatic: the next request is preceded by a summarization request.
    await send('second question [[plain]]');
    await waitIdle(30_000);
    await win.waitForSelector(`${tid('compaction-divider')}[data-trigger="auto"]`);
    assert(mock.chats('summary').length === summaries0 + 1, `one summarization request (got ${mock.chats('summary').length - summaries0})`);
    const sumReq = mock.chats('summary').at(-1);
    assert(!sumReq.body.tools?.length, 'summarization request carries no tools');
    assert(JSON.stringify(sumReq.body.messages).includes('ALPHA-OLD'), 'old messages went into the summarization request');
    const sent1 = JSON.stringify(mock.chats('plain').at(-1).body.messages);
    assert(sent1.includes('SUMMARY-MOCK #1'), 'next request contains the summary');
    assert(!sent1.includes('ALPHA-OLD'), 'summarized messages are no longer sent');
    assert(sent1.includes('second question'), 'latest user message kept verbatim');
    assert((await win.locator(tid('message-user'), { hasText: 'ALPHA-OLD' }).count()) === 1, 'full history still visible');
    assert((await win.locator(`${tid('context-meter')}.is-danger`).count()) === 0, 'context meter shows the post-compaction size');
    await win.click(`${tid('compaction-divider')} ${tid('compaction-toggle')}`);
    await win.waitForSelector(`${tid('compaction-summary')}:has-text("SUMMARY-MOCK #1")`);
    assert(await win.locator(tid('compact-context')).isDisabled(), 'nothing new to compact right after compaction');
    await shot('ka-compaction-auto');
    await assertNoRawKeys('compaction divider');

    // Manual: the composer button.
    await send('third question [[plain]]');
    await waitIdle();
    assert(await win.locator(tid('compact-context')).isEnabled(), 'compact button enabled');
    await win.click(tid('compact-context'));
    await win.waitForSelector(`${tid('compaction-divider')}[data-trigger="manual"]`, { timeout: 20_000 });
    await waitIdle();
    assert(mock.chats('summary').length === summaries0 + 2, 'manual compaction sent a summarization request');
    await send('fourth question [[plain]]');
    await waitIdle();
    const sent2 = JSON.stringify(mock.chats('plain').at(-1).body.messages);
    assert(
      sent2.includes('SUMMARY-MOCK #2') && !sent2.includes('SUMMARY-MOCK #1') && !sent2.includes('second question') && sent2.includes('third question'),
      `manual compaction kept only the latest exchange: ${sent2.slice(0, 400)}`,
    );

    // Settings: turning automatic compaction off.
    await win.click(tid('open-settings'));
    await win.click(tid('settings-tab-general'));
    const toggle = win.locator(tid('settings-auto-compact'));
    assert((await toggle.getAttribute('aria-checked')) === 'true', 'automatic compaction is on by default');
    assert((await win.inputValue(tid('settings-compact-threshold'))) === '80', 'default threshold 80 %');
    await toggle.click();
    await win.waitForFunction(() => document.querySelector('[data-testid="settings-auto-compact"]')?.getAttribute('aria-checked') === 'false');
    assert(await win.locator(tid('settings-compact-threshold')).isDisabled(), 'threshold disabled while off');
    await shot('ka-settings-compaction-off');
    await win.keyboard.press('Escape');
    await win.waitForSelector(tid('settings-dialog'), { state: 'detached' });
    const saved = await invoke('settings:get');
    assert(saved.value.autoCompact === false, 'toggle persisted');
    await send('fill it again [[bigctx]]');
    await waitIdle();
    const summaries1 = mock.chats('summary').length;
    await send('no compaction please [[plain]]');
    await waitIdle();
    assert(mock.chats('summary').length === summaries1, 'no summarization while the toggle is off');
    assert((await win.locator(tid('compaction-divider')).count()) === 2, 'no new divider');
    const on = await invoke('settings:update', { autoCompact: true });
    assert(on.ok && on.value.autoCompact === true, 'automatic compaction re-enabled');

    // A failing summarization leaves the chat unchanged and says so.
    failSummaries = true;
    try {
      await win.click(tid('compact-context'));
      await win.waitForSelector(tid('compaction-failed'), { timeout: 20_000 });
      await waitIdle();
    } finally {
      failSummaries = false;
    }
    assert((await win.locator(tid('compaction-divider')).count()) === 2, 'no divider after a failed compaction');
    await win.locator(tid('compaction-failed')).scrollIntoViewIfNeeded();
    await shot('ka-compaction-failed');
    await assertNoRawKeys('compaction failure');
  });

  await scenario('Georgian screenshots: settings providers tab', async () => {
    await win.click(tid('open-settings'));
    await win.click(tid('settings-tab-providers'));
    await win.waitForSelector(tid('providers-list'));
    await shot('ka-settings-providers');
    await assertNoRawKeys('settings providers');
    await win.click(tid('settings-tab-general'));
    await shot('ka-settings-general');
    await win.keyboard.press('Escape');
  });

  // Restart with the same profile.
  let sessionCountBefore = 0;
  await scenario('restart restores sessions; API keys are not stored in plaintext', async () => {
    sessionCountBefore = await win.locator(tid('session-item')).count();
    await app.close();
    app = null;
    // Scan the whole profile (app closed, so nothing is locked) for the plaintext keys.
    const hits = [...findInDir(profile, API_KEY), ...findInDir(profile, ANTHROPIC_KEY)];
    assert(hits.length === 0, `API key found in plaintext: ${hits.join(', ')}`);
    const secrets = JSON.parse(readFileSync(join(profile, 'secrets.json'), 'utf8'));
    assert(Object.keys(secrets.secrets ?? secrets).length >= 2, `both keys persisted (encrypted): ${Object.keys(secrets)}`);
    ({ a: app, w: win } = await launch(profile));
    await win.waitForSelector(tid('app-shell'));
    await win.waitForFunction((n) => document.querySelectorAll('[data-testid="session-item"]').length === n, sessionCountBefore);
    await openSessionByTitle('Do the full task');
    await win.waitForSelector(`${tid('tool-card')}[data-tool="run_command"]`);
    const cards = await win.locator(tid('tool-card')).count();
    assert(cards === 5, `tool cards restored (${cards})`);
    assert((await lastAssistantText()).includes('ყველაფერი მზადაა'), 'messages restored');
    // the key still works after the restart (decrypted from the store)
    await newChat();
    await pickModel('mock-gpt');
    await send('after restart [[plain]]');
    await waitIdle();
    assert((await lastAssistantText()).includes('სათაური'), 'chat works after restart');
    const last = mock.chats('plain').at(-1);
    assert(last.headers.authorization === `Bearer ${API_KEY}`, 'decrypted key sent after restart');
    // Compaction dividers and the full history survive the restart.
    await openSessionByTitle('ALPHA-OLD');
    await win.waitForFunction(() => document.querySelectorAll('[data-testid="compaction-divider"]').length === 2);
    const triggers = await win.$$eval(tid('compaction-divider'), (els) => els.map((e) => e.dataset.trigger).join(','));
    assert(triggers === 'auto,manual', `dividers restored in order: ${triggers}`);
    assert((await win.locator(tid('message-user'), { hasText: 'ALPHA-OLD' }).count()) === 1, 'full history restored');
  });

  // Screenshots in both languages / themes.
  async function screenshotPass(lang, theme) {
    await setLanguageAndTheme(lang, theme);
    const prefix = `${lang}-${theme}`;
    await openSessionByTitle('Do the full task');
    const writeToolCard = win.locator(`${tid('tool-card')}[data-tool="write_file"]`);
    await writeToolCard.waitFor();
    if (!(await writeToolCard.locator('.tool-body').count())) await writeToolCard.locator('.tool-summary').click();
    const cmdToolCard = win.locator(`${tid('tool-card')}[data-tool="run_command"]`);
    if (!(await cmdToolCard.locator('.tool-body').count())) await cmdToolCard.locator('.tool-summary').click();
    await writeToolCard.scrollIntoViewIfNeeded();
    await shot(`${prefix}-chat-tools-diff`);
    await assertNoRawKeys(`${prefix} chat`);
    await newChat();
    await pickModel('mock-gpt');
    await win.click(tid('permission-mode-ask'));
    await send('change notes [[approvalshot]]');
    const card = win.locator(tid('approval-card'));
    await card.waitFor({ timeout: 20_000 });
    await shot(`${prefix}-approval`);
    await assertNoRawKeys(`${prefix} approval`);
    await card.locator(tid('approval-deny')).click();
    await waitIdle();
    assert(readFileSync(join(project, 'notes.txt'), 'utf8') === NOTES, 'notes unchanged after deny');
    await win.click(tid('open-settings'));
    await win.click(tid('settings-tab-providers'));
    await win.waitForSelector(tid('providers-list'));
    await shot(`${prefix}-settings-providers`);
    await assertNoRawKeys(`${prefix} settings`);
    await win.click(`${tid('provider-row')} >> nth=0`);
    await win.waitForSelector(tid('models-editor'));
    await shot(`${prefix}-settings-provider-edit`);
    await win.click(tid('settings-tab-general'));
    await win.waitForSelector(tid('settings-compaction'));
    await shot(`${prefix}-settings-general`);
    await assertNoRawKeys(`${prefix} settings general`);
    await win.keyboard.press('Escape');
    await win.waitForSelector(tid('settings-dialog'), { state: 'detached' });
    // Compaction divider (expanded) and the composer's compact button.
    await openSessionByTitle('ALPHA-OLD');
    const divider = win.locator(tid('compaction-divider')).first();
    await divider.locator(tid('compaction-toggle')).click();
    await divider.locator(tid('compaction-summary')).waitFor();
    await divider.scrollIntoViewIfNeeded();
    await shot(`${prefix}-compaction`);
    await assertNoRawKeys(`${prefix} compaction`);
  }

  await scenario('English + dark theme screenshots', () => screenshotPass('en', 'dark'));
  await scenario('English + light theme screenshots', () => screenshotPass('en', 'light'));
  await scenario('Georgian + dark theme screenshots', () => screenshotPass('ka', 'dark'));

  await scenario('English onboarding screenshots (fresh profile)', async () => {
    await app.close();
    app = null;
    const fresh = join(tmp, 'profile-en');
    mkdirSync(fresh, { recursive: true });
    ({ a: app, w: win } = await launch(fresh));
    await win.waitForSelector(tid('onboarding-step-language'));
    await win.click(tid('onboarding-lang-en'));
    await win.waitForFunction(() => document.documentElement.lang === 'en');
    await shot('en-onboarding-language');
    await win.click(tid('onboarding-next'));
    await win.waitForSelector(tid('preset-custom'));
    await shot('en-onboarding-provider');
    await assertNoRawKeys('en onboarding');
    await win.click(tid('preset-custom'));
    await win.waitForSelector(tid('provider-form'));
    await shot('en-onboarding-provider-form');
  });
} catch (err) {
  console.error('Harness failure:', err);
  results.push({ name: 'harness', ok: false, error: err });
} finally {
  if (app) await app.close().catch(() => undefined);
  await mock.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} scenarios passed.`);
const noisy = pageErrors.filter((e) => !/Autofill|Electron Security Warning|ERR_CONNECTION_REFUSED/.test(e));
if (noisy.length) {
  console.log(`\nErrors logged by the app (${noisy.length}):`);
  for (const e of [...new Set(noisy)].slice(0, 30)) console.log(`  ${e.slice(0, 300)}`);
}
console.log(`Screenshots: ${shotsDir}`);
process.exit(failed.length ? 1 : 0);
