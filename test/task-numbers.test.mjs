import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Worker} from 'node:worker_threads';

const migration=readFileSync(new URL('../migrations/0032_native_task_numbers.sql',import.meta.url),'utf8');
function database(t,path=':memory:') {
  const db=new DatabaseSync(path);t.after(()=>db.close());
  db.exec(readFileSync(new URL('../migrations/0023_native_tasks.sql',import.meta.url),'utf8'));
  return db;
}
const insert="INSERT INTO native_tasks(id,title,instructions,created_by,created_at) VALUES (?,'Task','Brief','tester',?)";

test('number migration orders existing tasks by timestamp and UUID without changing their identity or version',t=>{
  const db=database(t);
  for(const [id,time] of [['c',20],['b',10],['a',10]])db.prepare(insert).run(id,time);
  db.exec(migration);
  assert.deepEqual(db.prepare('SELECT id,number,version FROM native_tasks ORDER BY number').all().map(row=>({...row})),[
    {id:'a',number:1,version:1},{id:'b',number:2,version:1},{id:'c',number:3,version:1},
  ]);
  assert.throws(()=>db.exec('UPDATE native_tasks SET number=9 WHERE id=\'a\''),/immutable/);
  assert.throws(()=>db.exec('UPDATE native_tasks SET number=NULL'),/immutable/);
  assert.throws(()=>db.exec("INSERT INTO native_tasks(id,title,instructions,created_by,number) VALUES('x','x','x','x',9)"),/automatically/);
  db.exec("UPDATE native_tasks SET phase='cancelled' WHERE id='a'");
  db.exec("DELETE FROM native_tasks WHERE id='a'");
  db.prepare(insert).run('d',30);
  assert.equal(db.prepare("SELECT number FROM native_tasks WHERE id='d'").get().number,4);
  // Restoring the same UUID keeps its original reservation.
  db.prepare(insert).run('a',10);
  assert.equal(db.prepare("SELECT number FROM native_tasks WHERE id='a'").get().number,1);
  assert.throws(()=>db.exec('DELETE FROM native_task_numbers'),/permanent/);
  db.exec('BEGIN');db.prepare(insert).run('rolled-back',40);db.exec('ROLLBACK');
  assert.equal(db.prepare("SELECT number FROM native_task_numbers WHERE task_id='rolled-back'").get(),undefined);
  db.exec("UPDATE native_tasks SET phase='draft' WHERE id='a'");
  assert.equal(db.prepare("SELECT number FROM native_tasks WHERE id='a'").get().number,1);
});

test('independent concurrent SQLite writers allocate unique numbers atomically, including duplicate UUID retries',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'metis-numbers-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'tasks.sqlite');
  const db=database(t,path);db.exec('PRAGMA journal_mode=WAL;');db.exec(migration);
  const code=`
    const {workerData,parentPort}=require('node:worker_threads');
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(workerData.path);
    db.exec('PRAGMA busy_timeout=10000');
    const insert=db.prepare("INSERT OR IGNORE INTO native_tasks(id,title,instructions,created_by) VALUES (?,'Task','Brief','tester')");
    for(let i=0;i<25;i++){insert.run(workerData.index+':'+i);insert.run('shared');}
    db.close();parentPort.postMessage('done');
  `;
  await Promise.all(Array.from({length:4},(_,index)=>new Promise((resolve,reject)=>{
    const worker=new Worker(code,{eval:true,workerData:{path,index}});
    worker.once('error',reject);worker.once('exit',status=>status?reject(Error('Writer exited '+status)):resolve());
  })));
  const rows=db.prepare('SELECT id,number FROM native_tasks').all();
  assert.equal(rows.length,101);
  assert.equal(new Set(rows.map(row=>row.number)).size,101);
  assert.ok(rows.every(row=>Number.isSafeInteger(row.number)&&row.number>0));
  assert.equal(db.prepare('SELECT count(*) AS count FROM native_task_numbers').get().count,101);
  assert.equal(db.prepare('SELECT max(number) AS number FROM native_task_numbers').get().number,101);
});
