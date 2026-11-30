import {emailAllowed} from './ui/auth.mjs';

export const bindingPattern=/^[a-z][a-z0-9_-]{0,63}$/;
const repositoryPattern=/^[a-zA-Z0-9][\w.-]{0,99}\/[a-zA-Z0-9][\w.-]{0,99}$/;
const allowedSettings=new Set(['binding','repository','credentialBinding','ref','executionTimeoutMs','requiredChecks','requiredDeploymentWorkflows','version']);

export function canManageRepositories(env,email){
  return emailAllowed(email)&&String(env.REPOSITORY_ADMIN_EMAILS??'').split(',').some(entry=>entry.trim().toLowerCase()===email.toLowerCase());
}
export function parseRegistration(body){
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!allowedSettings.has(key)))return null;
  const {binding,repository,credentialBinding,ref,executionTimeoutMs,requiredChecks=[],requiredDeploymentWorkflows=[],version}=body;
  if(!parseRepositoryDiscovery({repository,credentialBinding,ref})||
      typeof binding!=='string'||binding!==binding.trim()||!bindingPattern.test(binding)||
      !Number.isInteger(executionTimeoutMs)||executionTimeoutMs<1000||executionTimeoutMs>600000||
      !Number.isSafeInteger(version)||version<0||!validNames(requiredChecks)||!validNames(requiredDeploymentWorkflows))return null;
  return {binding,repository,credentialBinding,ref,executionTimeoutMs,requiredChecks,requiredDeploymentWorkflows,version};
}
export function parseRepositoryDiscovery(input){
  if(!input||typeof input!=='object')return null;
  const {repository,credentialBinding,ref}=input;
  if(![repository,credentialBinding,ref].every(value=>typeof value==='string'&&value===value.trim())||
    !repositoryPattern.test(repository)||repository.split('/').some(part=>part.endsWith('.git')||part.endsWith('.'))||
    !(credentialBinding==='github-app'||(credentialBinding.startsWith('protected:')&&bindingPattern.test(credentialBinding.slice(10))))||
    !validRef(ref))return null;
  return {repository,credentialBinding,ref};
}
function validRef(ref){
  return ref.length<=200&&ref!=='HEAD'&&(!ref.startsWith('refs/')||ref.startsWith('refs/heads/'))&&/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref)&&
    !ref.includes('..')&&ref.split('/').every(part=>part&&!part.startsWith('.')&&!part.endsWith('.')&&!part.endsWith('.lock'));
}
function validNames(names){
  return Array.isArray(names)&&names.length<=20&&names.every(name=>typeof name==='string'&&name.trim()===name&&name.length>0&&name.length<=128&&!/[\x00-\x1f\x7f]/.test(name))&&new Set(names).size===names.length;
}
function decode(row){
  if(!row)return null;
  const settings=JSON.parse(row.settings_json);
  delete settings.codexEnvironment;
  return {...settings,version:row.version};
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
