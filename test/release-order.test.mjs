import assert from 'node:assert/strict';
import test from 'node:test';
import {checkReleaseOrder} from '../scripts/check-release-order.mjs';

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
