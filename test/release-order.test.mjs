import assert from 'node:assert/strict';
import test from 'node:test';
import {checkReleaseOrder,readReleaseEvidence} from '../scripts/check-release-order.mjs';

const time = minute => new Date(Date.UTC(2026,11,4,8,minute)).toISOString();
const run = (id,sha,minute) => ({id,head_sha:sha,updated_at:time(minute),status:'completed'});
const release = minute => ({name:'deploy-production',conclusion:'success',completed_at:time(minute)});
const partial = minute => ({name:'terraform-apply',conclusion:'failure',steps:[
  {name:'Apply reviewed infrastructure',status:'completed',conclusion:'failure',completed_at:time(minute)},
]});
const contains = (a,b) => ['a','b','c'].indexOf(a)>=0 && ['a','b','c'].indexOf(a)<=['a','b','c'].indexOf(b);

test('queued releases can deploy their exact merge even while newer commits await verification',()=>{
  const runs=[run(1,'a',1),run(2,'b',2),run(3,'c',3)];
  const jobs=id=>id===1?[release(1)]:[];
  assert.equal(checkReleaseOrder('b',runs,jobs,contains),'a');
  assert.throws(()=>checkReleaseOrder('b',runs,()=>[],contains),/Cannot verify/);
});
test('a later full or partial release prevents an older or rewritten commit from deploying',()=>{
  const runs=[run(1,'a',1),run(3,'c',4)];
  for(const job of [release(3),partial(3)]) {
    const jobs=id=>id===1?[release(1)]:[job];
    assert.throws(()=>checkReleaseOrder('b',runs,jobs,contains),/Refusing release/);
    assert.doesNotThrow(()=>checkReleaseOrder('c',runs,jobs,contains));
  }
  assert.throws(()=>checkReleaseOrder('unrelated',[runs[0]],()=>[release(1)],contains),/Refusing release/);
});
test('an old workflow rerun is ordered by real production activity and skipped mutations do not count',()=>{
  const runs=[run(4,'c',3),run(1,'a',7),run(2,'b',5)];
  const jobs=id=>id===2?[release(5)]:id===1?[release(1)]:[{name:'terraform-apply',
    steps:[{name:'Apply reviewed infrastructure',status:'completed',conclusion:'skipped'}]}];
  assert.equal(checkReleaseOrder('b',runs,jobs,contains),'b');
  assert.throws(()=>checkReleaseOrder('a',runs,jobs,contains),/production revision b/);
});

test('parallel checks authorize one exact successful main push including rerun jobs',async()=>{
  const {mergeCheckRun,requireSuccessfulJobs}=await import('../scripts/wait-for-merge-checks.mjs');
  const repository='owner/repo',sha='a'.repeat(40);
  const run={id:1,event:'push',head_branch:'main',head_sha:sha,path:'.github/workflows/checks.yml',
    repository:{full_name:repository},status:'completed',conclusion:'success'};
  for(const other of [{event:'pull_request'},{head_branch:'other'},{path:'.github/workflows/ci.yml'},
    {head_sha:'b'.repeat(40)},{repository:{full_name:'fork/repo'}},{status:'queued'}]){
    assert.equal(mergeCheckRun([{...run,...other}],repository,sha),null);
  }
  assert.equal(mergeCheckRun([run],repository,sha),run);
  assert.throws(()=>mergeCheckRun([run,{...run,id:2,conclusion:'failure'}],repository,sha),/failure/);
  const jobs=['verify','terraform-plan'].map((name,i)=>({name,id:i+1,status:'completed',conclusion:'success'}));
  requireSuccessfulJobs([...jobs,{...jobs[0],id:0,conclusion:'failure'}]);
  assert.throws(()=>requireSuccessfulJobs([jobs[0]]),/terraform-plan/);
  assert.throws(()=>requireSuccessfulJobs([...jobs,{...jobs[0],id:3,conclusion:'skipped'}]),/verify/);
});

test('release evidence retries transient gateway errors and discards partial pages',()=>{
  const error=Object.assign(new Error('gateway'),{stderr:Buffer.from('gh: Server Error (HTTP 502)'),stdout:'partial'});
  const waits=[];
  let calls=0;
  assert.equal(readReleaseEvidence(()=>{if(++calls<3)throw error;return 'complete';},s=>waits.push(s)),'complete');
  assert.deepEqual(waits,[1,2]);
  assert.throws(()=>readReleaseEvidence(()=>{throw error;},()=>{}),/HTTP 502/);
  assert.throws(()=>readReleaseEvidence(()=>{throw Object.assign(new Error(),{stderr:'HTTP 403'});},()=>assert.fail()),/HTTP 403/);
});
