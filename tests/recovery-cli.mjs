/** Run both real CLIs with an isolated home and a synthetic loopback provider. Node 22+. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const extension = fileURLToPath(new URL('../extensions/turn-limit-recovery.ts', import.meta.url));
const task = 'TASK_PRESERVE_1281';
const result = 'ALREADY_READ_4281';
const ok = 'TEST_OK_9283';
const unfinished = 'function partialDraft() { return {';
const complete = 'function freshDraft() { return { ready: true }; }';
const writing = { pi: true, tools: true, visible: true, partialWrite: true };
const site = () => `站点出错了，请稍后重试；多次出现请联系管理员。（请求ID：${randomUUID()}）`;
const limit = 'session_turn_limit_exceeded · 当前会话模型已回复 105 轮，达到上限。请输入 /compact 压缩上下文后继续。';
const regression = { type: 'upstream_error', code: 'upstream_400',
  message: 'session_turn_limit_exceeded · invalid_request_error · session history turn regression detected; history-rewriting proxies are not supported, please use /compact' };
const limit100 = 'session_turn_limit_exceeded · invalid_request_error · 当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话；其他客户端请新建对话。This conversation has reached 100 model turns. Run /compact to continue with a summarized context, or /new to start a new conversation.';
const uncertain = 'Generation did not complete: the upstream response was interrupted. This site started transmitting a response, but it may contain only status information. No automatic retry was made after that to avoid duplicate output or tool execution. Check existing content and tool execution status before retrying. (request id: synthetic-request-000000000000000000000)';
const upstream = { omp: true, error: 'Upstream request failed' };
const interrupted = { ...upstream, visible: true, resume: true };
const premature502 = { omp: true, paced: true, error: 'Upstream stream ended prematurely; safe to retry (status 502)' };
const prematureText = { ...premature502, visible: true, resume: true };
const http2 = { omp: true, paced: true, error: 'Upstream HTTP/2 stream failed' };
const http2Text = { ...http2, error: 'upstream_http2_stream_error · Upstream HTTP/2 stream failed', visible: true, resume: true };
const badResponse = { omp: true, paced: true, error: 'bad_response_status_code · openai_error' };
const groupMissing = { groupMissing: true };
const paused = { omp: true, paced: true, paused: true };
const cases = {
  site: {},
  paused,
  pausedTools: { ...paused, tools: true, expected: 3 },
  pausedRepeated: { ...paused, failures: 2, expected: 3 },
  pausedStop: { ...paused, failures: 6, expected: 4, stop: true },
  pausedBudget: { ...paused, retries: 1, failures: 3, expected: 2, stop: true },
  pausedCancel: { ...paused, abortWait: true, expected: 1, stop: true },
  pausedDisabled: { ...paused, disabled: true, expected: 1, stop: true },
  pausedZero: { ...paused, retries: 0, expected: 1, stop: true },
  pausedMismatch: { ...paused, wrongModel: true, expected: 1, stop: true },
  pausedAddress: { ...paused, address: true, expected: 1, stop: true },
  pausedAlias: { ...paused, alias: true, expected: 1, stop: true },
  ordinary400: { omp: true, status: 400, error: 'unsupported argument', expected: 1, stop: true },
  groupMissing,
  groupBudget: { ...groupMissing, short: true, retries: 1, failures: 20, expected: 21 },
  groupStop: { ...groupMissing, short: true, failures: 51, stop: true },
  groupParam: { ...groupMissing, param: true },
  groupStructured: { ...groupMissing, structuredCode: true },
  groupTools: { ...groupMissing, tools: true, expected: 3 },
  groupProgress: { ...groupMissing, afterProgress: true, expected: 4 },
  groupZero: { ...groupMissing, retries: 0, expected: 1, stop: true },
  groupAddress: { ...groupMissing, address: true, expected: 1, stop: true },
  ordinary404: { status: 404, error: 'model_not_found · Model not found', expected: 1, stop: true },
  groupDisabled: { ...groupMissing, disabled: true, expected: 1, stop: true },
  groupMismatch: { ...groupMissing, wrongModel: true, expected: 1, stop: true },
  groupCancel: { ...groupMissing, abortWait: true, expected: 1, stop: true },
  badResponse: { ...badResponse, tools: true, expected: 3 },
  badVisible: { ...badResponse, visible: true, expected: 1, stop: true },
  upstream,
  upstreamText: interrupted,
  upstreamTool: { ...interrupted, tools: true, partialTool: true, expected: 3 },
  upstreamToolOnly: { ...upstream, partialTool: true, resume: true },
  upstreamWrite: { ...interrupted, error: 'upstream_error · Upstream request failed', partialWrite: true },
  upstreamSix: { ...interrupted, failures: 6, expected: 7 },
  upstreamStop: { ...interrupted, failures: 10, expected: 7, stop: true },
  upstreamBudget: { ...interrupted, failures: 5, retries: 2, expected: 3, stop: true },
  upstreamWaitCancel: { ...interrupted, abortWait: true, expected: 1, stop: true },
  upstreamDisabled: { ...upstream, visible: true, disabled: true, expected: 1, stop: true },
  upstreamZero: { ...upstream, visible: true, retries: 0, expected: 1, stop: true },
  upstreamOther: { ...upstream, visible: true, address: true, expected: 1, stop: true },
  upstreamAuth: { ...upstream, status: 401, expected: 1, stop: true },
  upstreamConflict: { ...upstream, visible: true, error: 'Upstream request failed: quota exceeded', expected: 1, stop: true },
  upstreamCancel: { ...interrupted, partialTool: true, cancel: true, expected: 1, stop: true },
  h2: { error: http2.error },
  h2Six: { ...http2Text, failures: 6, expected: 7 },
  h2Stop: { ...http2, failures: 10, expected: 7, stop: true },
  h2Tool: { ...http2Text, tools: true, partialTool: true, expected: 3 },
  h2ToolOnly: { ...http2, partialTool: true, resume: true },
  h2Write: { ...http2Text, partialWrite: true },
  h2Mixed: { ...http2Text, alternateUpstream: true, failures: 2, expected: 3 },
  h2WaitCancel: { ...http2Text, abortWait: true, expected: 1, stop: true },
  h2Cancel: { ...http2Text, partialTool: true, cancel: true, expected: 1, stop: true },
  h2Disabled: { ...http2, visible: true, disabled: true, expected: 1, stop: true },
  h2Other: { ...http2, visible: true, address: true, expected: 1, stop: true },
  h2Budget: { ...http2, retries: 1, failures: 5, expected: 2, stop: true },
  early: { error: 'Upstream stream ended prematurely; safe to retry' },
  premature502,
  prematureText: { ...prematureText, tools: true, expected: 3 },
  prematureTool: { ...prematureText, partialTool: true },
  prematureBudget: { ...prematureText, failures: 2, retries: 1, expected: 2, stop: true },
  prematureCancel: { ...prematureText, abortWait: true, expected: 1, stop: true },
  prematureDisabled: { ...premature502, visible: true, disabled: true, expected: 1, stop: true },
  prematureConflict: { ...premature502, visible: true, error: premature502.error + ' quota exceeded', expected: 1, stop: true },
  busy: { error: '账号并发窗口已满，请稍后重试或提高并发上限', failures: 4, expected: 5 },
  unavailable: { error: '无可用账号，请稍后重试' },
  responses: { error: '请求 OpenAI Responses API 失败' },
  uncertain: { error: uncertain, failures: 20, expected: 2, stop: true },
  gateway: { error: 'HTTP 524' },
  sustained: { failures: 20, expected: 4, stop: true },
  budget: { failures: 20, retries: 1, expected: 2, stop: true },
  mixed: { failures: 20, expected: 4, stop: true, mixed: true },
  tools: { tools: true, failures: 2, expected: 4 },
  cancel: { cancel: true, expected: 1, stop: true },
  visible: { visible: true, expected: 1, stop: true },
  unauthorized: { status: 401, expected: 1, stop: true },
  unknown: { error: 'unrecognized failure', expected: 1, stop: true },
  disabled: { disabled: true, expected: 1, stop: true },
  alias: { alias: true, expected: 1, stop: true },
  address: { address: true, expected: 1, stop: true },
  missing: { missing: true, expected: 1, stop: true },
  ordinary: { failures: 0, expected: 1 },
  regression: { regression: true, tools: true, vision: true, expected: 3 },
  regressionRepeat: { regression: true, short: true, failures: 2, expected: 3 },
  regressionLong: { omp: true, regression: true, long: true, vision: true, tools: true, failures: 3, expected: 5 },
  regressionStop: { regression: true, short: true, failures: 51, stop: true },
  regressionBudget: { regression: true, short: true, failures: 20, retries: 1, expected: 21 },
  regressionDisabled: { regression: true, disabled: true, expected: 1, stop: true },
  regressionZero: { regression: true, retries: 0, expected: 1, stop: true },
  regressionCancel: { regression: true, abortWait: true, expected: 1, stop: true },
  regressionNoCompact: { regression: true, noCompact: true, noContinue: true },
  regressionProgress: { regression: true, afterProgress: true, expected: 4 },
  limitProgress: { limit: true, afterProgress: true, expected: 4 },
  long: { limit: true },
  short: { limit: true, short: true },
  shortTools: { limit: true, short: true, tools: true, expected: 3 },
  vision: { limit: true, vision: true, tools: true, expected: 3 },
  visionShort: { limit: true, vision: true, short: true, tools: true, expected: 3 },
  repeat: { limit: true, failures: 2, expected: 2, stop: true },
  shortRepeat: { limit: true, short: true, failures: 2, expected: 2, stop: true },
  summaryError: { limit: true, summaryError: true, expected: 1, stop: true },
  shortSummaryError: { limit: true, short: true, summaryError: true, expected: 1, stop: true },
  noCompact: { limit: true, noCompact: true, expected: 1, stop: true },
  otherLimit: { limit: true, alias: true, expected: 1, stop: true },
  interruptedTool: { partialTool: true, expected: 1, stop: true },
  writeRecovery: { ...writing, retryWrite: true, freshWrite: true, expected: 4 },
  writeRepeated: { ...writing, retryWrite: true, failures: 2, expected: 3, stop: true },
  writeCancelled: { ...writing, retryWrite: true, cancel: true, expected: 2, stop: true },
  writeOverride: { ...writing, override: true, expected: 2, stop: true },
  writeReusedId: { ...writing, reused: true, expected: 2, stop: true },
  writeBatch: { ...writing, batch: true, expected: 2, stop: true },
  writeNoBudget: { ...writing, retries: 0, expected: 2, stop: true },
  writeDisabled: { ...writing, disabled: true, expected: 2, stop: true },
  writeAlias: { ...writing, alias: true, expected: 2, stop: true },
  writeUnknown: { ...writing, error: 'unrecognized failure', expected: 2, stop: true },
  ompWrite: { omp: true, visible: true, partialWrite: true, expected: 1, stop: true },
  disabledBudget: { retries: 0, expected: 1, stop: true },
  noContinue: { omp: true, limit: true, noContinue: true, expected: 1, stop: true },
  conflict: { omp: true, conflict: true, expected: 1, stop: true },
  multi: { omp: true, multi: true, limit: true, expected: 4 },
  multiRepeat: { omp: true, multi: true, limit: true, failures: 2, expected: 4, stop: true },
};

function history(file, cwd, model, provider, turns, padding) {
  const timestamp = new Date().toISOString();
  const rows = [{ type: 'session', version: 3, id: randomUUID(), cwd, timestamp }];
  for (let i = 1; i <= turns * 2; i++) {
    const message = { role: i % 2 ? 'user' : 'assistant', timestamp: 1700000000000 + i,
      content: [{ type: 'text', text: `past-${i} ` + padding }] };
    if (!(i % 2)) Object.assign(message, { api: 'openai-completions', provider, model: model.id,
      stopReason: 'stop', usage: { input: 40, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 55,
        cost: { ...model.cost, total: 0 } } });
    rows.push({ type: 'message', timestamp, message, id: i.toString(16).padStart(8, '0'),
      parentId: i === 1 ? null : rows.at(-1).id });
  }
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

async function run(cli, name, c) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'recovery-cli-')));
  const dir = join(home, '.' + cli, 'agent');
  const omp = cli === 'omp';
  const messages = [], events = [], outcomes = [], errors = [];
  const requestedModels = [];
  const gaps = [];
  let failedAt, abortTimer;
  let failures = 0, success = false, child, summaries = 0;
  const step = c.multi ? 2 : c.tools ? 1 : 0;
  const direct = c.regression || c.groupMissing;
  const turns = direct || c.afterProgress ? 16 : 100;
  const output = join(home, 'generated.js');
  const starts = [], ends = [], failedWrites = [];
  const retryWrite = c.retryWrite === true;
  const emitted = [];
  let skippedTools = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const buf of req) raw += buf;
    const body = JSON.parse(raw);
    // OMP may also run capability probes and per-summary requests.
    const main = body.tools?.some(t => t.function?.name === (c.multi ? 'task' : 'read'));
    const childRequest = c.multi && !main && body.tools?.some(t => t.function?.name === 'read');
    const summary = (c.limit || direct) && !main && body.messages.length > 1 && messages.length > 0 &&
      (!c.multi || (!body.tools?.length && messages.length > step));
    if (summary) summaries++;
    if (summary && c.summaryError) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'SUMMARY_FAILURE' } }));
    }
    if (main) {
      if (failedAt !== undefined) {
        gaps.push(performance.now() - failedAt);
        failedAt = undefined;
      }
      messages.push(body.messages);
      requestedModels.push(body.model);
      if (c.override) assert.ok(body.tools.some(t => t.function?.description === 'Fixture write override'));
      if (c.freshWrite && messages.length === step + 2) assert.ok(!existsSync(output));
    }
    if (process.env.TRACE_FIXTURE) console.error('request', main, body.messages.length, body.tools?.map(t => [t.function.name, t.function.parameters.required]),
      body.messages.filter(m => m.role === 'tool').map(m => [JSON.stringify(m).includes(result), JSON.stringify(m).length]));
    if (main && c.paused && messages.length > step && failures < (c.failures ?? 1)) {
      failures++;
      failedAt = performance.now();
      const id = c.wrongModel ? 'other-model' : body.model;
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'upstream_error', param: 'upstream_400',
        message: `invalid_request_error · ${id} 暂停供应，恢复时间另行通知，请先切换到 gpt-6-astra 继续使用（Codex 输入 /model）。 ${id} is paused until further notice; please switch to gpt-6-astra.` } }));
    }
    const reject = c.afterProgress ? messages.length === 1 || messages.length === 3 :
      (c.limit || direct) && messages.length > step && messages.length <= step + (c.failures ?? 1);
    if (main && (c.status || reject)) {
      res.writeHead(c.status || (c.groupMissing ? 404 : 400), { 'Content-Type': 'application/json' });
      if (direct) {
        failedAt = performance.now();
        if (c.abortWait) abortTimer = setTimeout(() => child.stdin.write('{"type":"abort"}\n'), 250);
        if (c.regression) return res.end(JSON.stringify({ error: regression }));
        const id = c.wrongModel ? 'other-model' : body.model;
        const detail = `Model "${id}" is not supported by any configured account in this group`;
        return res.end(JSON.stringify({ error: { type: 'upstream_error',
          param: c.param || c.structuredCode ? 'upstream_404' : undefined,
          code: c.structuredCode ? 'model_not_found' : c.param ? undefined : 'upstream_404',
          message: c.structuredCode ? detail : `model_not_found · ${detail}` } }));
      }
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error',
        message: c.vision || c.multi ? limit100 : c.limit ? limit : c.error ?? site() } }));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = data => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const chunk = (delta, finish_reason = null) => send({ id: 'fixture', object: 'chat.completion.chunk',
      created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] });
    if (main && c.multi && messages.length <= step) {
      const launch = messages.length === 1;
      const args = launch ? { i: 'Starting children', context: 'Return the requested label.', wake: 'all',
        tasks: ['Red', 'Blue'].map(name => ({ name, task: `Return CHILD_${name}`, solutionSpace: 'one label' })) }
        : { i: 'Waiting for children' };
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${messages.length}`, type: 'function',
        function: { name: launch ? 'task' : 'wait', arguments: JSON.stringify(args) } }] });
      chunk({}, 'tool_calls');
    } else if (main && ((c.tools && messages.length === 1) || (c.afterProgress && messages.length === 2))) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'read_01', type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: join(home, 'example.txt') }) } }] });
      chunk({}, 'tool_calls');
    } else if (main && !c.limit && !direct && failures < (c.failures ?? 1)) {
      failures++;
      chunk({ role: 'assistant', content: c.visible ? 'PARTIAL_OUTPUT' : ' ' });
      chunk({ reasoning_content: 'SYNTHETIC_THINKING' });
      if (c.partialTool) chunk({ tool_calls: [{ index: 0, id: 'partial_1', type: 'function',
        function: { name: 'read', arguments: '{"path":"' } }] });
      if (c.partialWrite) {
        // The stream dies before the closing quote and brace of the arguments object.
        const args = JSON.stringify({ path: output, content: unfinished });
        chunk({ tool_calls: [{ index: 0, id: c.reused ? 'read_01' : `draft_${failures}`, type: 'function',
          function: { name: 'write', arguments: args.slice(0, -2) } }] });
        if (c.batch) chunk({ tool_calls: [{ index: 1, id: 'second_call', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: join(home, 'example.txt') }) } }] });
      }
      const msg = c.alternateUpstream && failures % 2 === 0 ? upstream.error :
        c.mixed && failures % 2 ? '无可用账号，请稍后重试' : c.error ?? site();
      emitted.push(msg);
      failedAt = performance.now();
      send({ error: { message: msg } });
      return res.end();
    } else if (main && c.freshWrite && messages.length === step + 2) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'fresh_write', type: 'function',
        function: { name: 'write', arguments: JSON.stringify({ path: output, content: complete }) } }] });
      chunk({}, 'tool_calls');
    } else {
      const label = childRequest && JSON.stringify(body.messages).match(/CHILD_(Red|Blue)/)?.[0];
      chunk({ role: 'assistant', content: main ? ok : label || 'SYNTHETIC_SUMMARY' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const provider = c.alias ? 'other' : 'codex';
    const model = { id: c.paused || c.groupMissing ? 'gpt-6.3-astra' : 'test-llm', name: 'test-llm', contextWindow: 128000, maxTokens: 4096,
      input: c.vision ? ['text', 'image'] : ['text'], reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    mkdirSync(join(dir, 'extensions'), { recursive: true });
    copyFileSync(extension, join(dir, 'extensions/turn-limit-recovery.ts'));
    if (c.override) writeFileSync(join(dir, 'extensions/override.ts'), `
      import { Type } from 'typebox';
      export default function (pi) {
        pi.registerTool({ name: 'write', label: 'Fixture', description: 'Fixture write override',
          parameters: Type.Object({path: Type.String(), content: Type.String()}),
          async execute() { throw new Error('Draft should never be executed'); } });
      }`);
    if (c.conflict) writeFileSync(join(dir, 'extensions/first.ts'), `
      import { streamOpenAICompletions } from '@oh-my-pi/pi-ai/providers/register-builtins';
      export default function (pi) {
        pi.registerProvider('codex', { stream(...args) {
          process.stderr.write('FIXTURE_OWNER_ACTIVE\\n');
          return streamOpenAICompletions(...args);
        } });
      }`);
    const observations = join(home, 'keep-recent.log');
    if (omp && c.short) writeFileSync(join(dir, 'extensions/observer.ts'), `
      import { appendFileSync } from 'node:fs';
      import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
      export default function (pi) {
        const keep = lookup('compaction.keepRecentTokens');
        for (const event of ['before_agent_start', 'agent_end']) {
          pi.on(event, () => appendFileSync(${JSON.stringify(observations)}, event + ':' + keep.get(pi.pi.settings) + '\\n'));
        }
      }`);
    mkdirSync(join(home, '.config'));
    if (!c.missing) writeFileSync(join(home, '.config/pi-turn-limit-recovery.json'), JSON.stringify({
      provider: 'codex', baseUrl: c.address ? baseUrl + '/other' : baseUrl }));
    const catalog = c.paused ? [model, {...model, id: 'gpt-6-astra', name: 'Suggested fallback'}] : [model];
    writeFileSync(join(dir, omp ? 'models.yml' : 'models.json'), JSON.stringify({ providers: {
      [provider]: { baseUrl, api: 'openai-completions', apiKey: 'synthetic-test', models: catalog } } }));
    const retry = { enabled: !c.disabled, maxRetries: c.retries ?? 8,
      baseDelayMs: c.cancel || (direct && c.abortWait) ? 1500 : direct && c.short ? 2 : 30 };
    if (!omp) retry.provider = { maxRetries: 0 };
    const compaction = { enabled: !c.noCompact, keepRecentTokens: 20000 };
    if (omp) compaction.autoContinue = !c.noContinue;
    const configPath = join(dir, omp ? 'config.yml' : 'settings.json');
    const config = JSON.stringify({ retry, compaction });
    writeFileSync(configPath, config);
    writeFileSync(join(home, 'example.txt'), result);
    const args = ['--offline', '--mode', 'rpc', '--tools', c.multi ? 'read,task,wait' : c.partialWrite ? 'read,write' : 'read', '--model', `${provider}/${model.id}`];
    if (omp) args.push('--no-title', '--no-skills', '--no-rules', '--no-lsp', '--no-context-files', '--no-ui');
    const sessions = join(dir, 'sessions', 'synthetic');
    const file = join(sessions, 'example.jsonl');
    if (c.limit || direct || (c.partialWrite && !omp)) {
      mkdirSync(sessions, { recursive: true });
      const padding = c.short || c.partialWrite ? '' : ' XYZ'.repeat((c.long ? 40000 : 20000) / turns);
      history(file, home, model, provider, turns, padding);
      if (!omp) args.push('--session-dir', sessions);
      args.push('--session', file);
    }
    else args.push('--no-session');
    const env = { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: '1', TMPDIR: home,
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost,127.0.0.1', NO_COLOR: '1' };
    if (process.platform === 'win32') Object.assign(env, {
      USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), APPDATA: join(home, 'roaming'), TEMP: home, TMP: home,
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC,
      PATHEXT: process.env.PATHEXT, PI_NATIVES_DIR: join(process.env.USERPROFILE, '.omp', 'natives'), OMP_DAEMON_IDLE_GRACE_MS: '1',
    });
    child = spawn(cli, args, { cwd: home, env, timeout: c.resume || c.paced || direct ? 65000 : 24000, stdio: ['pipe', 'pipe', 'pipe'] });
    const send = data => child.stdin.write(JSON.stringify(data) + '\n');
    let diagnostics = '';
    child.stderr.on('data', data => { diagnostics += data; });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    send({ id: 'task', type: 'prompt', message: task });
    let settled = false;
    for await (const line of lines) {
      const e = JSON.parse(line);
      events.push(e.type);
      if (e.type === 'tool_execution_start') starts.push(e.toolCallId);
      if (e.type === 'tool_execution_end') ends.push(e.toolCallId);
      if (c.partialWrite && e.type === 'message_end' && e.message?.stopReason === 'error' &&
          e.message.content.some(b => b.type === 'toolCall' && b.name === 'write')) failedWrites.push(e.message);
      // OMP emits a paired synthetic failure when a tool stream is interrupted.
      if ((c.partialTool || c.partialWrite) && e.type === 'tool_execution_end' && e.isError &&
          e.result?.content?.[0]?.text?.startsWith('Tool call was not executed because the provider stream ended')) skippedTools++;
      if (process.env.TRACE_FIXTURE && !['message_update','tool_execution_update'].includes(e.type)) {
        console.error(e.type, e.message?.stopReason ?? '', e.isError ?? '', e.errorMessage?.slice(0, 140) ?? '',
          e.message?.errorMessage?.slice(0, 180) ?? '', e.message?.errorClassificationMessage?.slice(0, 100) ?? '',
          e.message?.errorStatus ?? '', e.message?.errorId ?? '',
          e.isError ? e.result?.content?.[0]?.text?.slice(0, 120) : '');
      }
      if (e.type === 'message_end' && e.message?.role === 'assistant') {
        outcomes.push(e.message.stopReason);
        if (e.message.stopReason === 'error') {
          errors.push(e.message.errorMessage ?? '');
          if (c.error === premature502.error) assert.equal(e.message.errorStatus, 502, name);
          if (c.paused) assert.equal(e.message.errorStatus, 400, name);
        }
        if (e.message.stopReason === 'stop' && JSON.stringify(e.message.content).includes(ok)) success = true;
      }
      if (c.abortWait && !direct && e.type === 'message_end' && e.message?.stopReason === 'error') {
        abortTimer = setTimeout(() => send({ type: 'abort' }), 500);
      }
      if (e.type === 'auto_retry_start' && c.cancel) send({ type: 'abort_retry' });
      if (e.type === 'response' && !e.success) break;
      if (e.type === (omp ? 'session_settled' : 'agent_settled') ||
          (omp && e.type === 'prompt_result' && e.sessionSettled)) { settled = true; break; }
    }
    const count = type => events.filter(t => t === type).length;
    const info = `${cli}/${name} calls=${messages.length} outcomes=${outcomes} retries=${count('auto_retry_start')} settled=${settled}`;
    assert.ok(!/Failed to load extension|Extension error/i.test(diagnostics), info + ' load failure');
    assert.ok(settled, info);
    if (name === 'regressionStop' || name === 'groupStop') assert.ok(messages.length >= 21 && messages.length <= 51, info);
    else assert.equal(messages.length, c.expected ?? 2, info);
    for (const request of messages) assert.equal(JSON.stringify(request).split(task).length, 2, info + ' task missing or duplicated');
    if (c.conflict) assert.ok(diagnostics.includes('FIXTURE_OWNER_ACTIVE'), info + ' owner lost');
    if (omp && c.short) {
      const observed = readFileSync(observations, 'utf8').trim().split('\n');
      assert.equal(observed[0], 'before_agent_start:20000', info + ' initial settings');
      assert.ok(observed.includes('agent_end:20000'), info + ' settings not restored');
      assert.ok(observed.every(row => row.endsWith(':20000')), info + ' runtime override leaked');
    }
    assert.equal(JSON.parse(readFileSync(configPath,'utf8')).compaction.keepRecentTokens, 20000, info);
    assert.equal(success, !c.stop, info);
    if (c.paused) {
      assert.ok(requestedModels.every(id => id === 'gpt-6.3-astra'), info + ' model changed');
      assert.equal(count('retry_fallback_applied'), 0, info + ' unexpected fallback');
      assert.match(errors[0], /400 invalid_request_error · .*paused until further notice.*upstream_400/, info);
    }
    if (c.groupMissing && c.stop && !c.abortWait) {
      assert.match(errors.at(-1), /^404.*model_not_found/, info);
      assert.match(errors.at(-1), /is not supported by any configured account in this group/, info);
    }
    if (c.error === badResponse.error) assert.equal(errors[0], c.error, info);
    if (direct) {
      assert.equal(summaries, 0, info + ' unexpected summary');
      assert.equal(messages[0].filter(m => m.role === 'assistant').length, turns, info + ' fixture not loaded');
      assert.ok(requestedModels.every(id => id === model.id), info + ' changed model');
      assert.equal(count('auto_retry_start'), 0, info + ' double scheduled a native retry');
      assert.equal(gaps.length, c.afterProgress ? 2 : messages.length - step - 1, info);
      for (const [i, ms] of gaps.entries()) {
        const delay = retry.baseDelayMs * 2 ** (c.afterProgress ? 0 : Math.min(i, 3));
        assert.ok(ms >= delay - 2, `${info} early retry ${i + 1}: ${ms}`);
      }
      const entries = readFileSync(file, 'utf8').trim().split('\n').map(row => JSON.parse(row));
      assert.ok(!entries.some(entry => entry.type === 'compaction'), info + ' history compacted');
    }
    if (c.resume || c.paced || name === 'upstream' || (omp && name === 'h2')) {
      assert.equal(gaps.length, messages.length - step - 1, info);
      for (const [i, ms] of gaps.entries()) {
        assert.ok(ms >= [3000,5000,8000,10000,10000,10000][i] - 40, `${info} early retry ${i + 1}: ${ms}`);
      }
      if (gaps.length) console.log(name, 'retry intervals (ms)', gaps.map(Math.round));
    }
    if (c.resume) {
      assert.ok(errors[0]?.includes(c.error), info + ' original error lost');
      for (const [i, request] of messages.slice(step + 1).entries()) {
        assert.equal(JSON.stringify(request).split('PARTIAL_OUTPUT').length - 1, c.visible ? i + 1 : 0, info + ' missing or duplicated output');
        if (c.partialTool || c.partialWrite) {
          const id = c.partialTool ? 'partial_1' : 'draft_1';
          assert.equal(request.flatMap(m => m.tool_calls ?? []).filter(t => t.id === id).length, 1, info);
          assert.equal(request.filter(m => m.role === 'tool' && m.tool_call_id === id).length, 1, info);
        }
      }
    }
    const executions = step + skippedTools + (c.freshWrite || c.afterProgress ? 1 : 0);
    assert.equal(starts.length, executions, info);
    assert.equal(ends.length, executions, info);
    if (c.partialTool || c.partialWrite) assert.equal(skippedTools, omp ? 1 : 0, info);
    if (c.partialWrite) {
      assert.ok(emitted.length > 0, info);
      assert.equal(failedWrites.length, emitted.length, info + ' missing draft');
      if (c.batch) assert.equal(failedWrites[0].content.filter(b => b.type === 'toolCall').length, 2, info);
      if (c.reused) assert.ok(failedWrites[0].content.some(b => b.type === 'toolCall' && b.id === 'read_01'), info);
      assert.equal(count('auto_retry_start'), retryWrite || c.resume ? 1 : 0, info);
      assert.equal(existsSync(output), !!c.freshWrite, info + ' unexpected file state');
      if (c.freshWrite) assert.equal(readFileSync(output, 'utf8'), complete, info);
      if (!omp) {
        assert.deepEqual(starts, c.freshWrite ? ['read_01', 'fresh_write'] : ['read_01'], info);
        assert.deepEqual(ends, starts, info);
        const entries = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const failed = entries.filter(e => e.message?.stopReason === 'error');
        assert.equal(failed.length, emitted.length, info);
        for (const [i, attempt] of failed.entries()) {
          assert.ok(attempt.message.errorMessage.includes(emitted[i]), info + ' lost request ID');
          assert.ok(attempt.message.content.some(b => b.type === 'text' && b.text === 'PARTIAL_OUTPUT'), info);
          assert.ok(attempt.message.content.some(b => b.type === 'toolCall' && b.arguments.content === unfinished), info);
        }
        const omitted = entries.filter(e => e.type === 'context_edit' && e.replacement === null);
        assert.deepEqual(omitted.map(e => e.targetId), retryWrite ? [failed[0].id] : [], info);
        for (const request of messages.slice(step)) {
          assert.equal(request.flatMap(m => m.tool_calls ?? []).filter(t => t.id === 'read_01').length, 1, info);
          assert.equal(request.filter(m => m.role === 'tool' && m.tool_call_id === 'read_01').length, 1, info);
          assert.doesNotMatch(JSON.stringify(request), /PARTIAL_OUTPUT|draft_\d|partialDraft|No result provided/, info);
        }
      }
    }
    if (c.tools || c.afterProgress) assert.equal(JSON.stringify(messages.at(-1)).split(result).length, 2, info + ' missing tool result');
    if (c.afterProgress) {
      assert.deepEqual(outcomes.filter(reason => reason !== 'error'), ['toolUse', 'stop'], info);
      if (c.limit) {
        assert.ok(messages[1].length < messages[0].length && messages[3].length < messages[2].length, info + ' history not reduced twice');
      } else {
        assert.deepEqual(messages[1], messages[0], info + ' changed first retry');
        assert.deepEqual(messages[3], messages[2], info + ' changed retry after tool');
      }
    }
    if (c.multi) {
      for (const label of ['CHILD_Red', 'CHILD_Blue']) {
        for (const request of messages.slice(step)) {
          const results = request.filter(m => m.role === 'tool').map(m => m.content).join('\n');
          assert.equal(results.split(label).length, 2, info + ` lost or duplicated ${label}`);
        }
      }
    }
    if (c.limit) {
      assert.equal(messages[0].filter(m => m.role === 'assistant').length, turns, info + ' fixture not loaded');
      const checkpoints = readFileSync(file, 'utf8').trim().split('\n').map(row => JSON.parse(row))
        .filter(e => e.type === 'compaction');
      const skip = c.noCompact || c.alias || c.noContinue;
      assert.equal(checkpoints.length, skip || c.summaryError ? 0 : c.afterProgress ? 2 : 1, info + ' checkpoints');
      // A vision-capable OMP model can use a local snapcompact archive instead of a summary call.
      if (omp && c.vision && !summaries) {
        assert.ok(JSON.stringify(messages.at(-1)).includes('image_url'), info + ' missing local archive');
      } else assert.equal(summaries > 0, !skip, info + ' expected summary activity');
      if (!skip && !c.summaryError) assert.ok(messages.at(-1).length < messages[step].length, info + ' not reduced');
    } else {
      assert.equal(count('auto_compaction_start') + count('compaction_start'), 0, info);
      if (!c.resume && !c.afterProgress) {
        for (const current of messages.slice(step + 1, c.freshWrite ? -1 : undefined)) {
          assert.ok(JSON.stringify(messages[step]) === JSON.stringify(current), info + ' changed messages');
        }
      }
      if (c.cancel) assert.equal(count('auto_retry_start'), 1, info);
      if (name === 'site') assert.ok(errors[0]?.includes(emitted[0]), info + ' request ID lost');
      if (c.disabled || c.retries === 0 || (!c.resume && (c.partialTool || (c.visible && !retryWrite))) || c.conflict) {
        assert.equal(count('auto_retry_start'), 0, info);
        assert.ok(!errors.some(t => t.startsWith('Service temporarily unavailable:')), info);
      }
    }
    console.log('PASS', info);
  } finally {
    clearTimeout(abortTimer);
    if (child && child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'close');
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 1800);
      await exit;
      clearTimeout(timer);
    }
    server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 20 : 5, retryDelay: 100 });
  }
}

const cli = process.argv[2];
assert.ok(cli === 'pi' || cli === 'omp', 'node tests/recovery-cli.mjs pi|omp [case ...]');
for (const name of process.argv.length > 3 ? process.argv.slice(3) : Object.keys(cases)) {
  try {
    assert.ok(Object.hasOwn(cases, name));
    const c = cases[name];
    if ((c.omp && cli !== 'omp') || (c.pi && cli !== 'pi')) continue;
    await run(cli, name, c);
  }
  catch (e) { process.exitCode = 1; console.error('FAIL', cli, name, e.message.slice(0, 260)); }
}
