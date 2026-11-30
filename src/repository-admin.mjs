import {emailAllowed} from './ui/auth.mjs';
import {canManageRepositories,parseRegistration,loadRegistration,saveRegistration} from './repository-registration.mjs';

const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
const fail=(message,status)=>json({error:{message}},status);

export async function repositoryAdministration(email,method,body,env,taskChoices=false,discovery=false){
  if(!emailAllowed(email))return fail('A verified From Trees identity is required.',403);
  const canManage=canManageRepositories(env,email);
  try{
    if(method==='GET'){
      const catalog=await env.CODEX_RUNTIME.repositoryCatalog();
      if(taskChoices)return json({repositories:catalog.repositories.filter(repo=>repo.configured).map(({binding,repository,ref})=>({binding,repository,ref}))});
      return json({...catalog,canManage});
    }
    if(method!=='POST')return fail('Method not allowed.',405);
    if(!canManage)return fail('Repository administrator access is required.',403);
    if(discovery){
      const options=await env.CODEX_RUNTIME.discoverRepositoryTrackingOptions(body);
      return json(options,options.ok?200:422);
    }
    const settings=parseRegistration(body);
    if(!settings)return fail('Check the alias, repository, branch, credential, and execution settings.',400);
    const existing=await loadRegistration(env.DB,settings.binding);
    if((existing?.version??0)!==settings.version)return fail('This registration changed. Reload and try again.',409);
    if(existing&&(existing.repository!==settings.repository||existing.credentialBinding!==settings.credentialBinding))
      return fail('Create a new alias to change the repository or credential binding.',409);
    const validation=await env.CODEX_RUNTIME.validateRepositoryRegistration(settings);
    if(!validation.ok)return json({error:{message:validation.message},setupUrl:validation.setupUrl},422);
    if(!await saveRegistration(env.DB,settings,email.toLowerCase()))return fail('This registration changed. Reload and try again.',409);
    return json({binding:settings.binding},settings.version===0?201:200);
  }catch{return fail('The repository service is temporarily unavailable.',503);}
}
