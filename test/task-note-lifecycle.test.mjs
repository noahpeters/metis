import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {runCodex} from '../runtime/container/execute.mjs';
import {readWorkerNotes,postWorkerNote,workerNoteContext} from '../runtime/container/task-notes.mjs';

const access={url:'https://notes.invalid/mcp',token:'private-worker-token',taskId:'task',attemptId:'attempt'};
const auth=JSON.stringify({tokens:{access_token:'synthetic-access',id_token:'synthetic-id'}});
const stages={plan:'Plan: inspect code, implement and verify.',decision:'Decision: reuse scoped MCP; avoids another comment system.',handoff:'Handoff: implementation done; next run verification.',blocker:'Evidence: fixture 404. Recovery: alternate mirror 404. Intervention: provide fixture checksum.',final:'Final: implemented fixture support; node --test passed.'};
function transport({failure,history=[],calls=[]}={}) {
  return async(_url,init)=>{
    const rpc=JSON.parse(init.body);calls.push(rpc);
    if(rpc.method==='initialize')return Response.json({result:{}});
    if(rpc.method==='tools/list')return Response.json({result:{tools:[{name:'list_task_notes'},...(failure==='unavailable'?[]:[{name:'append_task_note'}])]}});
    if(rpc.params.name==='list_task_notes')return Response.json({result:{structuredContent:{notes:history,next:null}}});
    if(failure==='unavailable')return Response.json({error:{code:-32601}});
    if(failure==='permission')return new Response(null,{status:403});
    if(failure==='timeout')return new Promise(()=>{});
    return Response.json({result:{structuredContent:{note:{sequence:1}}}});
  };
}
function spawnAgent(work) {
  return ()=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.kill=()=>{};
    let prompt='';child.stdin.on('data',chunk=>prompt+=chunk);
    child.stdin.on('finish',()=>{void (async()=>{
      const outcome=await work(prompt);
      for(const event of [{type:'thread.started',thread_id:'fixture-thread'},
        {type:'item.completed',item:{type:'command_execution',status:'completed',exit_code:0}},
        {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(outcome)}},{type:'turn.completed'}])child.stdout.write(JSON.stringify(event)+'\n');
      child.emit('close',0);
    })().catch(error=>child.emit('error',error));});return child;
  };
}
const completed={status:'completed',summary:'Implemented and verified.',blockers:[]};
for(const mode of ['initial','retry','resume','rework'])test(`${mode} assembles shared lifecycle instructions after fresh history`,async()=>{
  const calls=[];
  const history=mode==='initial'?[]:[{sequence:1,task_id:access.taskId,body:'Prior plan and discovery'}];
  const receipt=await runCodex({taskId:'attempt',logicalTaskId:'task',executionSlice:mode==='resume'?1:0,instructions:mode==='rework'?'Rework (fix_issues): revise tests.':'Implement task.',notes:access},auth,{
    notesFetch:transport({history,calls}),spawnProcess:spawnAgent(async prompt=>{
      assert.equal(calls.at(-1).params.name,'list_task_notes');
      for(const text of ['before implementation','significant discoveries and architectural decisions','Before checkpointing or yielding','exact intervention needed','Before reporting completion','writes are best-effort','Reads remain fail-closed','same UUID request_id','skip already recorded content','Never include secrets'])assert.ok(prompt.includes(text),text);
      assert.match(prompt,/metis_notes\.append_task_note/);assert.match(prompt,/Model output and execution logs alone do not count/);
      assert.ok(prompt.includes(JSON.stringify(history)));assert.ok(!prompt.includes(access.token));
      return completed;
    })
  });assert.equal(receipt.state,'completed');assert.equal(receipt.result.notesRead.count,history.length);
});

// Deterministic agent fixture exercises the instructed usage contract, not live model compliance.
for(const [stage,body] of Object.entries(stages))for(const failure of ['unavailable','permission','timeout'])test(`${stage}: ${failure} writes retain fallback and continue workflow`,async()=>{
  const calls=[],fallback=[],workflow=[];
  const notesFetch=transport({failure,calls});
  const receipt=await runCodex({taskId:'attempt',logicalTaskId:'task',instructions:'work',notes:access},auth,{
    notesFetch,spawnProcess:spawnAgent(async()=>{
      const result=await postWorkerNote(access,body,'0a8d8eb7-a193-4076-83fe-09ea0264f2ad',notesFetch,{timeoutMs:5});
      if(!result.posted)fallback.push(result);
      workflow.push(stage==='blocker'?'report genuine blocker':stage==='handoff'?'checkpoint/yield':'continue implementation/completion');
      return stage==='blocker'?{status:'blocked',summary:body,blockers:['Provide fixture checksum.']}:completed;
    })
  });
  assert.equal(receipt.state,stage==='blocker'?'blocked':'completed');
  assert.equal(fallback[0].intendedNote,body);assert.equal(fallback[0].failure,'task_note_write_unavailable');assert.equal(workflow.length,1);
  const writes=calls.filter(c=>c.params?.name==='append_task_note');assert.equal(writes.length,stage==='blocker'?4:2);
  assert.deepEqual(writes[0].params,writes[1].params);assert.ok(!JSON.stringify(fallback).includes(access.token));
  if(stage==='blocker'){
    assert.equal(receipt.reason,'task_agent_blocked');assert.equal(receipt.result.noteWriteFallback.posted,false);
    assert.match(receipt.result.noteWriteFallback.intendedNote,/Recovery: alternate mirror/);
    assert.deepEqual(writes[2].params,writes[3].params);
  }
});

test('read-only catalog permits work; missing read tool and malformed/foreign history fail closed',async()=>{
  assert.deepEqual(await readWorkerNotes(access,transport({failure:'unavailable'})),[]);
  await assert.rejects(readWorkerNotes(access,async()=>Response.json({result:{tools:[]}})),/task_notes_unavailable/);
  await assert.rejects(readWorkerNotes(access,transport({history:[{task_id:'foreign',sequence:1}]})),/task_notes_invalid/);
  assert.ok(!workerNoteContext(access,[]).includes(access.token));
});

test('ambiguous committed write retries identical request and yields one durable note',async()=>{
  const durable=new Map();let writes=0;
  const result=await postWorkerNote(access,stages.final,'0a8d8eb7-a193-4076-83fe-09ea0264f2ad',async(_url,init)=>{
    const args=JSON.parse(init.body).params.arguments;writes++;
    durable.set(args.request_id,args.body);
    if(writes===1)throw Error('response lost');
    return Response.json({result:{structuredContent:{note:{sequence:1}}}});
  });
  assert.equal(result.posted,true);assert.equal(writes,2);assert.equal(durable.size,1);
});

for(const failure of ['unavailable','permission','timeout'])test(`runtime diagnostic ${failure} retains fallback without changing original receipt`,async()=>{
  const {recordRuntimeNote}=await import('../src/task-notes.mjs');
  const receipt={state:'blocked',reason:'repository_agent_blocked',result:{containerStopped:true}};
  const before=structuredClone(receipt),calls=[];
  const env={DB:{prepare(){return {bind(...args){calls.push(args);return {run(){
    if(failure==='timeout')return new Promise(()=>{});
    throw Error(failure+' sensitive transport details');
  }};}};}}};
  const fallback=await recordRuntimeNote(env,{id:'attempt',task_id:'task'},receipt,0,false,{timeoutMs:5});
  assert.equal(fallback.posted,false);assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);
  assert.match(fallback.intendedNote,/repository_agent_blocked/);assert.doesNotMatch(JSON.stringify(fallback),/sensitive transport/);
  assert.deepEqual(receipt,before);
});
