import {emailAllowed} from './ui/auth.mjs';

export const bindingPattern=/^[a-z][a-z0-9_-]{0,63}$/;
const repositoryPattern=/^[a-zA-Z0-9][\w.-]{0,99}\/[a-zA-Z0-9][\w.-]{0,99}$/;
const allowedSettings=new Set(['binding','repository','credentialBinding','ref','executionTimeoutMs','codexEnvironment','requiredChecks','requiredDeploymentWorkflows','version']);

export function canManageRepositories(env,email){
  return emailAllowed(email)&&String(env.REPOSITORY_ADMIN_EMAILS??'').split(',').some(entry=>entry.trim().toLowerCase()===email.toLowerCase());
}
export function parseRegistration(body){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!allowedSettings.has(key)))return null;
  const {binding,repository,credentialBinding,ref,executionTimeoutMs,codexEnvironment='',requiredChecks=[],requiredDeploymentWorkflows=[],version}=body;
  if(![binding,repository,credentialBinding,ref,codexEnvironment].every(value=>typeof value==='string'&&value===value.trim())||
      !bindingPattern.test(binding)||!repositoryPattern.test(repository)||repository.split('/').some(p=>p.endsWith('.git')||p.endsWith('.'))||
      !(credentialBinding==='github-app'||(credentialBinding.startsWith('protected:')&&bindingPattern.test(credentialBinding.slice(10))))||
      !validRef(ref)||!Number.isInteger(executionTimeoutMs)||executionTimeoutMs<1000||executionTimeoutMs>600000||
      !Number.isSafeInteger(version)||version<0||!validNames(requiredChecks)||!validNames(requiredDeploymentWorkflows))return null;
  if(codexEnvironment.length>300)return null;
  if(codexEnvironment){
    try{
      const url=new URL(codexEnvironment);
      if(url.origin!=='https://chatgpt.com'||!url.pathname.startsWith('/codex/')||url.username||url.password||url.search||url.hash||url.href!==codexEnvironment)return null;
    }catch{return null;}
  }
  return {binding,repository,credentialBinding,ref,executionTimeoutMs,codexEnvironment,requiredChecks,requiredDeploymentWorkflows,version};
}
function validRef(ref){
  return ref.length<=200&&ref!=='HEAD'&&(!ref.startsWith('refs/')||ref.startsWith('refs/heads/'))&&/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref)&&
    !ref.includes('..')&&ref.split('/').every(part=>part&&!part.startsWith('.')&&!part.endsWith('.')&&!part.endsWith('.lock'));
}
function validNames(names){
  return Array.isArray(names)&&names.length<=20&&names.every(name=>typeof name==='string'&&name.trim()===name&&name.length>0&&name.length<=128&&!/[\x00-\x1f\x7f]/.test(name))&&new Set(names).size===names.length;
}
function decode(row){
  return row?{...JSON.parse(row.settings_json),version:row.version}:null;
}
export async function loadRegistration(db,binding){
  return decode(await db.prepare('SELECT settings_json,version FROM repository_registrations WHERE binding=?').bind(binding).first());
}
export async function listRegistrations(db){
  const {results}=await db.prepare('SELECT settings_json,version FROM repository_registrations ORDER BY binding').all();
  return results.map(decode);
}
export async function saveRegistration(db,settings,email){
  const {binding,version,...fields}=settings;
  const raw=JSON.stringify({binding,...fields});
  const result=version===0
    ?await db.prepare('INSERT INTO repository_registrations(binding,settings_json,updated_by) VALUES(?,?,?) ON CONFLICT(binding) DO NOTHING RETURNING version').bind(binding,raw,email).first()
    :await db.prepare('UPDATE repository_registrations SET settings_json=?,updated_by=?,updated_at=unixepoch(),version=version+1 WHERE binding=? AND version=? RETURNING version').bind(raw,email,binding,version).first();
  return !!result;
}
