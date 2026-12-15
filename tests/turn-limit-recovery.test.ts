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

test('does not replay visible output, tool calls, images, unknown blocks or aborts', () => {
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
  for (const text of ['Upstream HTTP/2 stream failed','upstream_http2_stream_error · Upstream HTTP/2 stream failed',
    'Stream ended without finish_reason','HTTP 524']) {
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
