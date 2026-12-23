import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { apply } from '../src/index.js';
import { executeEdit, retireLegacyMarkers } from '../src/lib/inplace.js';
import { withdrawnTurns } from '../src/lib/surface.js';

const desktop = !!process.versions.electron && !!process.env.DSH_INSTALL_DIR;
test('真实宿主回放：旧标记、同名用户消息及多次撤回', {skip: !desktop}, async () => {
  const require = createRequire(process.env.DSH_INSTALL_DIR + '/package.json');
  const {foldSurface} = require('@deepseek-ai/dsh-session-store');
  const {deriveEventMessage,validateSessionEventData} = require('@deepseek-ai/dsh-session');
  const events=[];
  const session={
    get surface(){return foldSurface(events)},
    snapshotEvents:()=>events.slice(),
    append(type,data,options){
      const event={seq:events.length,type,time:Date.now(),data,...options};
      validateSessionEventData(event,'test');
      foldSurface([...events,event]);
      events.push(event);
      return event;
    },
  };
  const agent={session,status:'idle'};
  const ctx={ get:()=>({get:()=>agent}) };
  const visible=()=>session.surface.nodes.map(seq=>deriveEventMessage(events[seq])).filter(Boolean);
  const append=(text,kind='user',options={surfaceOp:'append'})=>session.append('user/message',{
    id:`msg-${events.length}`,role:'user',source:{kind},content:[{type:'text',text}],
  },options).seq;
  session.append('system/message',{turn:1,step:1,message:{id:'sys',role:'system',content:[],source:{kind:'system-prompt'}}},{surfaceOp:'append'});
  const legacy='(session-rewind)';
  for(let turn=1;turn<=3;turn++) {
    session.append('turn/start',{turn});
    const seq=append('撤回这条');
    session.append('turn/end',{turn});
    append(legacy,'session-rewind',{surfaceOp:{op:'replace',startSeq:seq,endSeq:seq},sourceEventSeqs:[seq]});
  }
  session.append('turn/start',{turn:4});
  const kept=append(legacy);
  session.append('turn/end',{turn:4});
  assert.equal(visible().length,4);
  let hook;
  apply({on:(name,fn)=>{hook=fn},inject:()=>{}});
  assert.equal(await hook({agent,turn:5,step:1},async()=>42),42);
  const size=events.length;
  retireLegacyMarkers(session,5,2);
  assert.equal(events.length,size);
  assert.deepEqual(visible(),[events[kept].data]);
  assert.deepEqual(withdrawnTurns(events),[1,2,3]);
  for(let turn=5;turn<=14;turn++) {
    session.append('turn/start',{turn});
    const seq=append('新的测试消息');
    session.append('turn/end',{turn});
    await executeEdit({ctx,sessionId:'test',seq});
    assert.deepEqual(visible(),[events[kept].data]);
  }
  assert.ok(!withdrawnTurns(events).includes(4));
  assert.equal(withdrawnTurns(events).length,13);
});
