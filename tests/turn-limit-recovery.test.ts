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
const regression = 'session_turn_limit_exceeded · invalid_request_error · session history turn regression detected; history-rewriting proxies are not supported, please use /compact';

test('recognizes the explicit turn-limit format before applying scope', () => {
  assert.equal(hasTurnLimitGuidance(explicitLimit), true);
  assert.equal(hasTurnLimitGuidance(`400: {"code":"upstream_400","message":"${explicitLimit}"}`), true);
  assert.equal(hasTurnLimitGuidance('session_turn_limit_exceeded: 当前会话达到 100 轮上限，请输入 /compact'), true);
});

test('retries history regressions without using the numeric turn compaction allowance', () => {
  const errorMessage = `400 ${regression} (type=upstream_error code=upstream_400)\nraw-http-request=/tmp/request.json`;
  const msg = { ...failure, errorMessage, errorStatus: 400, errorId: 400, content: [] };
  const hint = classify(target, model, msg, 'omp');
  assert.equal(hint, 'regression');
  assert.equal(classify(target, model, { ...failure, errorMessage: `400 ${regression}` }, 'pi'), hint);
  const piError = `400: ${JSON.stringify({code: 'upstream_400', message: regression, type: 'upstream_error'})}`;
  assert.equal(classify(target, model, { ...failure, errorMessage: piError }), hint);
  assert.equal(classify(target, model, { ...failure, errorMessage: piError.slice(0, -1) }), undefined);
  assert.equal(classify(target, model, { ...failure, errorMessage: piError.replace('upstream_400', 'upstream_503') }), undefined);
  for (const text of [regression.replace('session_turn_limit_exceeded', 'invalid_request_error'),
    regression.replace('history-rewriting proxies are not supported, ', ''),
    regression.replace('/compact', '/new'), 'session_turn_limit_exceeded · please use /compact',
    errorMessage.replace('upstream_400', 'upstream_503')]) {
    assert.equal(classify(target, model, { ...msg, errorMessage: text }, 'omp'), undefined);
  }
  assert.equal(classify(target, model, { ...msg, errorStatus: 503 }, 'omp'), undefined);
  assert.equal(classify(target, model, { ...msg, errorId: 503 }, 'omp'), undefined);
  assert.equal(hasTurnLimitGuidance(errorMessage), false);
  assert.equal(hasTurnLimitGuidance(piError), false);
  const budget = new RecoveryWindow();
  assert.equal(budget.nextDirect('regression')?.attempt, 1);
  assert.equal(budget.decide('compact'), 'compact');
  assert.equal(budget.nextDirect('regression')?.attempt, 2);
  assert.equal(budget.decide('compact'), undefined);
});

test('draws one inclusive history retry limit per step, separate from ordinary retry hints', () => {
  const draws = [0, 0.5, 1 - Number.EPSILON];
  const budget = new RecoveryWindow(() => draws.shift() ?? assert.fail('redrew a spent retry limit'));
  for (const limit of [20, 35, 50]) {
    for (let attempt = 1; attempt <= limit; attempt++) {
      assert.deepEqual(budget.nextDirect('regression'), {attempt, limit});
    }
    assert.equal(budget.nextDirect('regression'), undefined);
    assert.equal(budget.nextDirect('regression'), undefined);
    assert.equal(budget.decide('probe'), 'retry');
    budget.progress();
  }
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
  for (const errorMessage of [explicitLimit,regression,site]) {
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
  for (const errorMessage of [site,explicitLimit,regression]) {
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
  assert.equal(w.decide('compact'),'compact');
  assert.equal(w.decide('compact'),undefined);
  for(let n=0;n<8;n++) { w.progress(); assert.equal(w.decide('capacity'),'retry'); }
  w.progress();
  assert.equal(w.decide('retry'),undefined);
});

test('OMP retries only empty relay errors for the current model with matching status and no conflicting evidence', () => {
  const missing = `404 model_not_found · Model "${model.id}" is not supported by any configured account in this group (type=upstream_error code=upstream_404)`;
  for (const [msg, hint] of [
    [{...failure, errorMessage: missing, errorStatus: 404, errorId: 404}, 'group'],
    [{...failure, errorMessage: missing.replace('code=', 'param='), errorStatus: 404, errorId: 404}, 'group'],
    [{...failure, errorMessage: 'bad_response_status_code · openai_error', errorId: 0}, 'relay'],
  ] as const) {
    assert.equal(classify(target, model, {...msg, content: []}, 'omp'), hint);
    assert.equal(classify(target, model, msg), undefined);
    for (const override of [{errorStatus: 401}, {errorId: 403}, {errorStatus: 429}, {rawStopReason: 'stop'},
      {errorClassificationMessage: 'quota exceeded'}, {stopReason: 'aborted'}, {content: [{type: 'toolCall'}]},
      {content: [{type: 'text', text: 'published'}]}, {errorMessage: missing.replace(model.id, 'other')},
      {errorMessage: '404 model_not_found'}, {errorMessage: msg.errorMessage + ' invalid key'}]) {
      assert.equal(classify(target, model, {...msg, ...override}, 'omp'), undefined);
    }
  }
  const budget = new RecoveryWindow();
  assert.equal(budget.decide('relay'), 'retry');
  assert.equal(budget.decide('resume'), 'retry');
  assert.equal(budget.decide('relay'), 'retry');
  assert.equal(budget.decide('relay'), undefined);
});

test('requires the complete Pi group rejection for the active model and matching upstream status', () => {
  const error = {type: 'upstream_error', code: 'upstream_404',
    message: `model_not_found · Model "${model.id}" is not supported by any configured account in this group`};
  const msg = {...failure, errorMessage: `404: ${JSON.stringify(error)}`};
  assert.equal(classify(target, model, msg), 'group');
  for (const text of [msg.errorMessage.slice(0, -1), msg.errorMessage.replace('upstream_404', 'upstream_403'),
    msg.errorMessage.replace(model.id, 'other'), msg.errorMessage.replace('404:', '400:'),
    msg.errorMessage.replace('upstream_error', 'invalid_request_error'), msg.errorMessage.replace('model_not_found · ', '')]) {
    assert.equal(classify(target, model, {...msg, errorMessage: text}), undefined);
  }
  assert.equal(classify(target, model, {...msg, errorStatus: 503}), undefined);
  assert.equal(classify(target, model, {...msg, errorId: 400}), undefined);
});

test('group retries and history retries have independent bounds until the model makes progress', () => {
  const draws = [0, 0.5, 1 - Number.EPSILON];
  const budget = new RecoveryWindow(() => draws.shift() ?? assert.fail('redrew a spent retry limit'));
  for (let attempt = 1; attempt <= 20; attempt++) {
    assert.deepEqual(budget.nextDirect('group'), {attempt, limit: 20});
  }
  assert.equal(budget.nextDirect('group'), undefined);
  assert.deepEqual(budget.nextDirect('regression'), {attempt: 1, limit: 35});
  assert.equal(budget.nextDirect('group'), undefined);
  budget.progress();
  for (let attempt = 1; attempt <= 50; attempt++) {
    assert.deepEqual(budget.nextDirect('group'), {attempt, limit: 50});
  }
  assert.equal(budget.nextDirect('group'), undefined);
});
test('OMP retries a complete mixed-relay pause notice only for the current model', () => {
  const paused = `400 invalid_request_error · ${model.id} 暂停供应，恢复时间另行通知，请先切换到 fallback-model 继续使用（Codex 输入 /model）。 ${model.id} is paused until further notice; please switch to fallback-model. (type=upstream_error param=upstream_400)`;
  const msg = { ...failure, content: [], errorMessage: paused, errorId: 400, errorStatus: 400 };
  assert.equal(classify(target, model, msg, 'omp'), 'relay');
  assert.equal(classify(target, model, msg, 'pi'), undefined);
  for (const suffix of ['\nraw-http-request=C:\\synthetic\\request.json', '\r\nraw-http-request=/tmp/request.json']) {
    assert.equal(classify(target, model, {...msg, errorMessage: paused + suffix}, 'omp'), 'relay');
  }
  for (const override of [{errorStatus: 401}, {errorStatus: undefined}, {errorId: 135168}, {errorId: 403},
    {rawStopReason: 'stop'}, {errorClassificationMessage: 'invalid API key'}, {stopReason: 'aborted'},
    {content: [{type: 'toolCall'}]}, {content: [{type: 'text', text: 'published'}]}, {content: [{type: 'image'}]},
    {errorMessage: paused.replaceAll(model.id, 'other-model')},
    {errorMessage: paused.replace(`${model.id} is paused`, 'other-model is paused')},
    {errorMessage: paused.replace('switch to fallback-model.', 'switch to another-model.')},
    {errorMessage: paused.replace('upstream_400', 'upstream_403')},
    {errorMessage: '400 invalid_request_error · unsupported argument'},
    {errorMessage: '400 ' + model.id + ' is paused until further notice'},
    {errorMessage: paused + ' quota exceeded'},
    {errorMessage: paused + '\nraw-http-request=/tmp/request.json\nadditional error'},
  ]) assert.equal(classify(target, model, {...msg, ...override}, 'omp'), undefined);
  for (const override of [{provider: 'other'}, {baseUrl: target.baseUrl + '/other'},
    {api: 'openai-responses'}, {id: 'fallback-model'}]) {
    assert.equal(classify(target, {...model, ...override}, msg, 'omp'), undefined);
  }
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

test('Pi preserves the ID, delegates retries, and requires progress before another compaction', () => {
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
  handler({ message: { ...failure, stopReason: 'aborted' } }, ctx);
  assert.equal(handler({ message: matched }, ctx), undefined);
  handler({ message: { ...failure, stopReason: 'toolUse' } }, ctx);
  assert.ok(handler({ message: matched }, ctx));
  assert.equal(handler({ message: matched }, ctx), undefined);
  assert.ok(settled);
  settled();
  assert.ok(handler({ message: matched }, ctx));
});
