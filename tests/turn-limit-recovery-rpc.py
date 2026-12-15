"""Offline Pi RPC regression test. Only synthetic sessions and a loopback relay."""
import json, os, shutil, subprocess, tempfile, threading, uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

EXT = Path(__file__).resolve().parents[1] / 'extensions/turn-limit-recovery.ts'
LIMIT = 'session_turn_limit_exceeded · invalid_request_error · 当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续。This conversation has reached 100 model turns. Run /compact to continue.'
TASK = 'SYNTHETIC_TASK_037'
SUMMARY = 'SYNTHETIC_CHECKPOINT_041'

class Relay(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['content-length'])))
        text = json.dumps(body['messages'])
        step = 'resume' if SUMMARY in text else 'prompt' if TASK in text else 'summary'
        self.server.calls.append((step, text.count(TASK), sum(m['role']=='assistant' for m in body['messages'])))
        mode = self.server.mode
        if step == 'prompt' and mode == 'network':
            self.connection.close()
            return
        if step == 'prompt' and mode != 'ordinary' or step == 'resume' and mode == 'repeat' or step == 'summary' and mode == 'summary-error':
            msg = {'rate':'rate_limit_exceeded', 'auth':'invalid API key'}.get(mode, LIMIT)
            self.send_response({'rate':429, 'auth':401}.get(mode, 400))
            self.send_header('Content-Type','application/json')
            self.end_headers()
            self.wfile.write(json.dumps({'error':{'type':'invalid_request_error','message':msg}},ensure_ascii=False).encode())
            return
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.end_headers()
        content = SUMMARY if step == 'summary' else LIMIT if mode == 'ordinary' else 'FINISHED'
        for delta, finish in [({'role':'assistant','content':content},None),({},'stop')]:
            chunk = {'id':'test','model':body['model'],'object':'chat.completion.chunk','choices':[{'index':0,'delta':delta,'finish_reason':finish}]}
            self.wfile.write(('data: '+json.dumps(chunk)+'\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')

def run(root, server, mode):
    server.mode, server.calls = mode, []
    provider = 'alternate' if mode == 'short' else 'sample'
    model = 'sample-model'
    config = {'baseUrl':f'http://127.0.0.1:{server.server_port}/v1','apiKey':'test-only','api':'openai-completions', 'models':[{'id':model,'contextWindow':200000,'maxTokens':4096}]}
    (root/'models.json').write_text(json.dumps({'providers':{provider:config}}))
    (root/'.config').mkdir()
    (root/'.config'/'pi-turn-limit-recovery.json').write_text(json.dumps({'provider':provider,'baseUrl':config['baseUrl']}))
    (root/'settings.json').write_text(json.dumps({'retry':{'enabled':False,'provider':{'maxRetries':0}}}))
    stamp = datetime.now(timezone.utc).isoformat()
    entries = [dict(type='session',version=3,id=str(uuid.uuid4()),timestamp=stamp,cwd=str(root))]
    usage = dict(input=10,output=3,cacheRead=0,cacheWrite=0,totalTokens=13,cost=dict(input=0,output=0,cacheRead=0,cacheWrite=0,total=0))
    for i in range(100):
        for role in ('user','assistant'):
            text = f'past-{i}' + (' ABC' * 250 if mode != 'short' else '')
            message = dict(role=role,content=[dict(type='text',text=text)],timestamp=1700000000000+i)
            if role=='assistant': message.update(api='openai-completions',provider=provider,model=model,stopReason='stop',usage=usage)
            entries.append(dict(type='message',id=f'{len(entries):08x}',parentId=entries[-1]['id'] if len(entries)>1 else None,message=message,timestamp=stamp))
    sessions = root/'sessions'/'synthetic'
    sessions.mkdir(parents=True)
    session = sessions/'sample.jsonl'
    session.write_text(''.join(json.dumps(e)+'\n' for e in entries))
    env = dict(PATH=os.environ['PATH'],HOME=str(root),PI_CODING_AGENT_DIR=str(root),PI_OFFLINE='1')
    cmd = ['pi','--offline','--mode','rpc','--no-tools','--model',provider+'/'+model,'--session-dir',str(sessions),'--session',str(session)]
    with subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=env,cwd=root,text=True) as p:
        timer = threading.Timer(24,p.kill)
        timer.start()
        try:
            print(json.dumps({'type':'prompt','message':TASK}),file=p.stdin,flush=True)
            events=[]
            for line in p.stdout:
                event=json.loads(line)
                events.append(event)
                if event['type']=='agent_settled' or event.get('success') is False: break
        finally:
            timer.cancel()
            p.stdin.close()
            try: p.wait(3)
            except subprocess.TimeoutExpired: p.kill()
    outcomes=[e['message']['stopReason'] for e in events if e['type']=='message_end' and e['message']['role']=='assistant']
    compact=sum(json.loads(line)['type']=='compaction' for line in session.read_text().splitlines())
    print(mode,server.calls,'checkpoints',compact,'outcomes',outcomes,flush=True)
    assert events and events[-1]['type']=='agent_settled'
    calls=server.calls
    assert calls and calls[0]==('prompt',1,100)
    if mode in ('short','long','repeat'):
        assert compact==1 and [s[0] for s in calls]==['prompt','summary','resume']
        assert calls[-1][1]==1 and calls[-1][2]<100
        assert outcomes==['error','error' if mode=='repeat' else 'stop']
    elif mode=='summary-error':
        assert compact==0 and [s[0] for s in calls]==['prompt','summary'] and outcomes==['error']
        assert any(e['type']=='compaction_end' and e.get('errorMessage') for e in events)
    else:
        assert compact==0 and len(calls)==1 and outcomes==['stop' if mode=='ordinary' else 'error']

if __name__=='__main__':
    failures=[]
    with ThreadingHTTPServer(('127.0.0.1',0),Relay) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        for mode in ('long','repeat','summary-error','ordinary','rate','auth','network','short'):
            with tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp).resolve()
                (root/'extensions').mkdir()
                shutil.copy(EXT,root/'extensions')
                try: run(root,server,mode)
                except AssertionError: failures.append(mode)
        server.shutdown()
    assert not failures, failures
