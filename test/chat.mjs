import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { apply } from '../src/index.js';

function setup(kind) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { source: {kind:'user'}, content:[{type:'text',text:'  原文\n第二行'}] } },
  ];
  if (kind !== 'running') events.push({type:'turn/end',seq:3,data:{turn:1,reason:{kind}}});
  const agent = {
    status: kind === 'running' ? 'running' : 'idle',
    cancelled: 0,
    cancel() { this.status = 'idle'; this.cancelled++; },
    session: {
      surface: { nodes: [1,2] }, snapshotEvents: () => events,
      append(type,data,options) {
        const event = {type,data,...options,seq:events.length+1};
        events.push(event);
        this.surface.nodes = [1,event.seq];
        return event;
      },
    },
  };
  const handlers = new Map();
  let preStep;
  apply({
    on(name, fn) { assert.equal(name,'agent/pre-step'); preStep = fn; },
    get(key) {
      assert.ok(['agents','webRuntime'].includes(key));
      if (key === 'agents') return {get: () => agent};
    },
    inject(services,fn) {
      assert.deepEqual(services,['webServer']);
      fn({effect:f=>f(),webServer:{register:({path,handler})=>handlers.set(path,handler)}});
    },
  });
  assert.deepEqual([...handlers.keys()].sort(),['candidates','cuts','inplace'].map(x=>'/api/chat-rewind.'+x));
  async function post(path,body={},origin='http://localhost') {
    const req = {method:'POST',headers:{host:'localhost',origin,'content-type':'application/json'},
      async *[Symbol.asyncIterator]() { yield JSON.stringify({sessionId:'test',...body}); }};
    const result = {};
    await handlers.get('/api/chat-rewind.'+path)(req,{writeHead:s=>result.status=s,end:s=>result.body=JSON.parse(s)});
    return result;
  }
  return {post,agent,events,preStep};
}
for (const kind of ['running','stopped','completed']) test('只撤回会话并返回原文：'+kind,async()=>{
  const {post,agent,events}=setup(kind);
  assert.equal((await post('candidates')).body.turns[0].edit,kind!=='completed');
  const result=await post('inplace',{seq:2});
  assert.equal(result.status,200);
  assert.equal(result.body.prompt,'  原文\n第二行');
  assert.equal(agent.cancelled,kind==='running'?1:0);
  assert.equal(events.at(-1).type,'developer/message');
  assert.deepEqual(events.at(-1).data.message.content,[]);
  assert.deepEqual(events.at(-1).surfaceOp,{op:'replace',startSeq:2,endSeq:2});
  assert.deepEqual((await post('cuts')).body.hiddenTurns,[1]);
  assert.equal((await post('inplace',{seq:2})).status,409);
});
test('旧参数与跨站请求均不产生会话事件或停止任务',async()=>{
  const {post,events,agent}=setup('running');
  for (const restoreFiles of [true,false]) assert.equal((await post('inplace',{seq:2,restoreFiles})).status,400);
  assert.equal((await post('inplace',{seq:2},'https://example.org')).status,403);
  assert.equal(events.length,2);
  assert.equal(agent.cancelled,0);
});
test('发布代码没有工作区操作、旧恢复入口或修饰键判断',()=>{
  for (const file of ['lib/client.js','src/index.js','src/lib/route.js','src/lib/inplace.js','src/lib/surface.js']) {
    const code=readFileSync(new URL('../'+file,import.meta.url),'utf8');
    assert.doesNotMatch(code,/node:fs|child_process|restoreFiles|restoreTurns|\.restore\b|fs\/|shiftKey|writeFile|unlink\(|\.archive\b|session-rewind\./i);
  }
});
