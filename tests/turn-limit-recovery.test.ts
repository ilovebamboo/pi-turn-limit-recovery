import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { classify, hasTurnLimitGuidance, installPi, RecoveryWindow } from '../extensions/turn-limit-recovery.ts';

const target = { provider: 'sample', baseUrl: 'https://example.invalid/v1' };
const model = { ...target, id: 'sample-model', api: 'openai-completions' };
const ctx = {model, hasPendingMessages: () => false};
const site = '站点出错了，请稍后重试；多次出现请联系管理员。（请求ID：abc12345-1234-4abc-8123-123456abcdef）';
const failure = { role: 'assistant', model: model.id, provider: target.provider, api: model.api,
  stopReason: 'error', errorMessage: site, content: [{type: 'text', text: ' '}, {type: 'thinking'}] };

const explicitLimit = 'session_turn_limit_exceeded · 当前会话模型已回复 100 轮，达到上限。请输入 /compact 压缩上下文后继续。This conversation has reached 100 model turns. Run /compact to continue with a summarized context.';

test('recognizes the explicit turn-limit format before applying scope', () => {
  assert.equal(hasTurnLimitGuidance(explicitLimit), true);
  assert.equal(hasTurnLimitGuidance(`400: {"code":"upstream_400","message":"${explicitLimit}"}`), true);
  assert.equal(hasTurnLimitGuidance('session_turn_limit_exceeded: 当前会话达到 100 轮上限，请输入 /compact'), true);
});

test('does not mistake rate limits, network errors, or incomplete messages for turn limits', () => {
  assert.equal(hasTurnLimitGuidance('rate_limit_exceeded: too many requests'), false);
  assert.equal(hasTurnLimitGuidance('ECONNRESET while reading from upstream'), false);
  assert.equal(hasTurnLimitGuidance('invalid API key'), false);
  assert.equal(hasTurnLimitGuidance('session_turn_limit_exceeded: request is invalid'), false);
  assert.equal(hasTurnLimitGuidance('100 model turns reached; run /compact'), false);
  assert.equal(hasTurnLimitGuidance('session_turn_limit_exceeded: 100 turns limit, run compact'), false);
});

test('requires the exact provider, address, transport and current model for both actions', () => {
  for (const errorMessage of [explicitLimit,site]) {
    const msg = { ...failure, errorMessage };
    for (const override of [{provider:'alias'}, {baseUrl:target.baseUrl+'-other'},
      {baseUrl:target.baseUrl+'?a=1'}, {api:'openai-responses'}, {id:'other'}]) {
      assert.equal(classify(target, {...model,...override}, msg), undefined);
    }
    assert.equal(classify(target, model, {...msg,provider:'alias'}), undefined);
    assert.equal(classify(target, undefined, msg), undefined);
  }
  assert.equal(classify(target, {...model,baseUrl:target.baseUrl+'/'}, failure), 'retry');
});

test('matches only the full temporary error with a UUID and no conflicting status', () => {
  assert.equal(classify(target,model,{...failure,errorId:0}), 'retry');
  assert.equal(classify(target,model,{...failure,errorMessage:site.replace('：','：\n   ')}), 'retry');
  for (const errorMessage of ['站点出错了，请稍后重试', site.slice(0,-3), '401 '+site,
    'HTTP 524', 'upstream_http2_stream_error', '429 '+explicitLimit, 'context_length_exceeded: '+explicitLimit]) {
    assert.equal(classify(target,model,{...failure,errorMessage}), undefined);
  }
  for (const errorStatus of [400,401,403,429,500,503,524]) {
    assert.equal(classify(target,model,{...failure,errorStatus}), undefined);
  }
});

test('classification alone cannot replay visible output, tool calls, images, unknown blocks or aborts', () => {
  for (const errorMessage of [site,explicitLimit]) {
    const msg = {...failure,errorMessage};
    for (const block of [{type:'text',text:'published'}, {type:'toolCall'}, {type:'image'}, {type:'unknown'}]) {
      assert.equal(classify(target,model,{...msg,content:[block]}), undefined);
    }
    for (const override of [{role:'toolResult'}, {role:'user'}, {stopReason:'stop'}, {stopReason:'aborted'}]) {
      assert.equal(classify(target,model,{...msg,...override}), undefined);
    }
  }
});

test('only fills known gaps, leaving native classifications and unrelated faults alone', () => {
  const check = (errorMessage: string, host: 'pi'|'omp'='pi') => classify(target,model,{...failure,errorMessage},host);
  for (const text of ['Stream ended without finish_reason','HTTP 524']) {
    assert.equal(check(text),undefined);
    assert.equal(check(text,'omp'),'retry');
  }
  for (const text of ['无可用账号，请稍后重试','账号并发窗口已满，请稍后重试或提高并发上限',
    'gateway_concurrency_limit · response.failed · Concurrency limit exceeded for account, please retry later']) {
    assert.equal(check(text),'capacity');
  }
  assert.equal(check('请求 OpenAI Responses API 失败'),'probe');
  assert.equal(check('Upstream stream ended prematurely; safe to retry'),'retry');
  assert.equal(check('522: {"code":"upstream_522","message":"Upstream returned status 522","type":"upstream_error"}'),'retry');
  for (const t of ['HTTP 404', '522: {"code":"upstream_522","message":"Please pay"}',
    '401: '+explicitLimit, 'HTTP 503 '+explicitLimit, 'quota exceeded '+explicitLimit,
    'Retry budget exhausted after 20 retries: '+site, 'quota exceeded',
    'Generation did not complete: retry', '卡住了，请重试', 'invalid_request_error', 'cancelled']) {
    assert.equal(check(t),undefined);
    assert.equal(check(t,'omp'),undefined);
  }
});

test('only unambiguous OMP HTTP/2 interruptions can request paced recovery', () => {
  for (const errorMessage of ['Upstream HTTP/2 stream failed', 'upstream_http2_stream_error · Upstream HTTP/2 stream failed']) {
    const msg = { ...failure, errorMessage, errorId: 0 };
    assert.equal(classify(target, model, msg, 'omp'), 'resume');
    assert.equal(classify(target, model, msg, 'pi'), undefined);
    for (const override of [{errorStatus: 401}, {errorStatus: 429}, {errorId: 403}, {errorId: 135168 | 1024},
      {rawStopReason: 'stop'}, {errorClassificationMessage: 'quota exceeded'}, {errorMessage: errorMessage + ': invalid key'},
      {stopReason: 'aborted'}, {content: [{type: 'image'}]}, {content: [{type: 'toolCall'}]}]) {
      assert.equal(classify(target, model, {...msg, ...override}, 'omp'), undefined);
    }
  }
});

test('consecutive failures share a budget, even when the relay changes IDs or reasons', () => {
  const w = new RecoveryWindow();
  assert.equal(w.decide('probe'),'retry');
  assert.equal(w.decide('probe'),undefined);
  assert.equal(w.decide('retry'),'retry');
  assert.equal(w.decide('retry'),undefined);
  assert.equal(w.decide('capacity'),'retry');
  assert.equal(w.decide(undefined),undefined);
  assert.equal(w.decide('capacity'),undefined);
  assert.equal(w.decide('compact'),'compact');
  w.progress();
  assert.equal(w.decide('probe'),'retry');
  assert.equal(w.decide('compact'),undefined);
  for(let n=0;n<8;n++) { w.progress(); assert.equal(w.decide('capacity'),'retry'); }
  w.progress();
  assert.equal(w.decide('retry'),undefined);
});

function piFixture() {
  const handlers = new Map<string, (event: any, context: any) => any>();
  const branch: unknown[] = [];
  const tools = ['read', 'edit', 'write'].map(name => ({ name, sourceInfo: {source: 'builtin', path: `builtin:${name}`} }));
  const settings = {retry: {enabled: true, maxRetries: 3}};
  const context = { ...ctx, sessionManager: {getBranch: () => branch} };
  installPi({
    getSettings: () => settings,
    getAllTools: () => tools,
    getActiveTools: () => tools.map(t => t.name),
    on: (name: string, handler: (event: any, context: any) => any) => handlers.set(name, handler),
  } as unknown as ExtensionAPI, target);
  function emit(name: string, event: object = {}, override: object = {}) {
    const handler = handlers.get(name);
    assert.ok(handler, name);
    return handler(event, {...context, ...override});
  }
  function draft(name = 'write', id = 'draft_1') {
    const call = {type: 'toolCall', id, name, arguments: {path: 'local.txt'}};
    const message = {...failure, timestamp: 100, content: [{type: 'text', text: 'Progress'}, {type: 'thinking'}, call]};
    const update = (type: string, extra: object = {}) => emit('message_update', {
      assistantMessageEvent: {type, partial: message, contentIndex: 2, ...extra},
    });
    emit('turn_start');
    emit('message_start', {message});
    update('text_delta', {contentIndex: 0, delta: 'Progress'});
    update('toolcall_start');
    update('toolcall_delta', {delta: '{"path":"local.txt"'});
    const finish = (changes: object = {}, options: object = {}) =>
      emit('message_end', {message: {...message, ...changes}}, options);
    return {message, call, update, finish};
  }
  return {branch, tools, settings, emit, draft};
}

test('Pi regenerates only a live, unfinished file call and preserves the raw error content', () => {
  for (const name of ['read','edit','write']) {
    const {draft, emit} = piFixture();
    const {message, finish} = draft(name);
    const retried = finish();
    assert.deepEqual(retried.message, {...message, errorMessage: `Service temporarily unavailable: ${site}`});
    assert.equal(message.errorMessage, site);
    assert.equal(draft(name, 'new_id').finish(), undefined);
    emit('turn_start');
    emit('message_end', {message: {...failure, stopReason: 'toolUse'}});
    assert.ok(draft(name, 'next_step').finish());
  }
  for (const name of ['bash','send','custom']) assert.equal(piFixture().draft(name).finish(), undefined);
  const {emit, draft} = piFixture();
  const {message} = draft();
  emit('agent_settled');
  assert.equal(emit('message_end', {message}), undefined);
});

test('Pi vetoes execution, results, prior IDs, unknown tool origins and ambiguous streams', () => {
  for (const event of ['tool_execution_start','tool_execution_update','tool_execution_end','tool_call','tool_result']) {
    const {draft, emit} = piFixture();
    const {finish} = draft();
    emit(event, {toolCallId: 'draft_1'});
    assert.equal(finish(), undefined, event);
  }
  for (const event of ['message_start','message_end']) {
    const {draft, emit} = piFixture();
    const {finish} = draft();
    emit(event, {message: {role: 'toolResult', toolCallId: 'draft_1'}});
    assert.equal(finish(), undefined, event);
  }
  for (const message of [{role:'toolResult', toolCallId:'draft_1'},
    {role:'assistant',content:[{type:'toolCall',id:'draft_1'}]}]) {
    const {branch, draft} = piFixture();
    branch.push({type:'message',message});
    assert.equal(draft().finish(), undefined);
  }
  const {draft, tools} = piFixture();
  tools[2].sourceInfo.source = 'sdk';
  assert.equal(draft().finish(), undefined);
  tools.pop();
  assert.equal(draft().finish(), undefined);
  for (const event of ['toolcall_start','toolcall_end','text_delta','image_start']) {
    const {update, finish} = piFixture().draft();
    update(event, {delta:'late output'});
    assert.equal(finish(), undefined, event);
  }
  const {update, finish} = piFixture().draft();
  update('toolcall_delta', {contentIndex: 3});
  assert.equal(finish(), undefined);
});

test('Pi keeps scope, retry settings and output guards on the draft exception', () => {
  const {call} = piFixture().draft();
  for (const change of [{timestamp:101}, {rawStopReason:'tool_calls'}, {provider:'alias'}, {api:'other'},
    {stopReason:'aborted'}, {errorStatus:403}, {errorId:500}, {errorClassificationMessage:'conflict'},
    {errorMessage:explicitLimit}, {errorMessage:'无可用账号，请稍后重试'}, {errorMessage:site.slice(0,-3)},
    {content:[{type:'text',text:'Progress'}]}, ...['image','unknown','toolCall'].map(type =>
      ({content:[{type},{type:'thinking'},call]})), ...[{id:'other'}, {arguments:{}}, {namespace:'remote'},
      {name:'bash'}, {argumentsError:'invalid'}].map(fields => ({content:[...failure.content,{...call,...fields}]}))]) {
    assert.equal(piFixture().draft().finish(change), undefined, JSON.stringify(change));
  }
  for (const options of [{signal:AbortSignal.abort()}, {hasPendingMessages:()=>true}, {sessionManager:undefined},
    {model:{...model,baseUrl:target.baseUrl+'-other'}}, {model:{...model,id:'other'}}]) {
    assert.equal(piFixture().draft().finish({}, options), undefined);
  }
  const {draft,settings} = piFixture();
  settings.retry.maxRetries = 0;
  assert.equal(draft().finish(), undefined);
});

test('Pi preserves the ID, delegates retries, and allows at most one compaction per run', () => {
  let handler: ((event: any, ctx: any) => unknown) | undefined;
  let settled: (() => void) | undefined;
  installPi({
    getSettings: () => ({}),
    on(event: string, callback: (event: any, ctx: any) => unknown) {
      if (event === 'message_end') handler = callback;
      if (event === 'agent_settled') settled = () => callback({}, {});
    },
  } as unknown as ExtensionAPI, target);
  assert.ok(handler);
  const retried = handler({message:failure},ctx) as {message: typeof failure};
  assert.equal(retried.message.errorMessage, `Service temporarily unavailable: ${site}`);
  assert.equal(failure.errorMessage,site);
  assert.equal(handler({message:failure},{...ctx,signal:AbortSignal.abort()}),undefined);
  assert.equal(handler({message:failure},{...ctx,hasPendingMessages:()=>true}),undefined);
  const matched = { ...failure, errorMessage: explicitLimit };
  const transformed = handler({ message: matched }, ctx) as { message: typeof matched };
  assert.match(transformed.message.errorMessage, /^context_length_exceeded:/);
  assert.equal(matched.errorMessage, explicitLimit);

  assert.equal(handler({ message: matched }, ctx), undefined);
  assert.ok(settled);
  settled();
  assert.ok(handler({ message: matched }, ctx));
});
