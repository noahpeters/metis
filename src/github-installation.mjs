import {createGithubAppJwt} from './github.mjs';

export const githubHeaders = authorization => ({
  ...(authorization?{authorization}:{}),
  accept: 'application/vnd.github+json',
  'user-agent': 'metis-repository-service',
  'x-github-api-version': '2022-11-28',
});

const githubOrigin = 'https://api.github.com';
const gitHubAppSettings = 'https://github.com/settings/installations';
const requestOptions = { redirect: 'manual' };
const permits = (permissions, name, level) => permissions?.[name] === 'write' || permissions?.[name] === level;

export const writePermissions = { contents:'write', pull_requests:'write', issues:'write' };
const readPermissions = ['contents', 'pull_requests', 'checks', 'statuses', 'actions'];

export function githubAppCredentials(env, repository) {
  const owner=repository?.split('/')[0].toLowerCase();
  const owners=owner&&env.GITHUB_APPS_BY_OWNER_JSON?JSON.parse(env.GITHUB_APPS_BY_OWNER_JSON):null;
  const scoped=owners&&Object.hasOwn(owners,owner)?owners[owner]:null;
  const app=scoped??{appId:env.GITHUB_APP_ID,privateKey:env.GITHUB_APP_PRIVATE_KEY};
  return app?.appId&&app?.privateKey?app:null;
}

export function missingPublishingPermissions(installation, settings) {
  const required={...writePermissions};
  if(settings.requiredDeploymentWorkflows.length)required.actions='read';
  if(settings.requiredChecks.length)Object.assign(required,{checks:'read',statuses:'read'});
  return Object.entries(required).filter(([name,level])=>!permits(installation.permissions,name,level))
    .map(([name,level])=>name.replaceAll('_',' ')+' ('+(level==='write'?'read and write':'read')+')');
}

export function discoveryPermissions(installation) {
  return Object.fromEntries(readPermissions.filter(name => permits(installation.permissions, name, 'read')).map(name => [name,'read']));
}

function setupLink(installation) {
  if (!installation) return null;
  const slug = installation.app_slug;
  if (typeof installation.html_url === 'string' &&
      /^https:\/\/github\.com\/(?:organizations\/[\w-]+\/)?settings\/installations\/\d+$/.test(installation.html_url))
    return installation.html_url;
  return typeof slug === 'string' && /^[a-z0-9-]+$/.test(slug)
    ? 'https://github.com/apps/' + slug + '/installations/new'
    : null;
}

function sameOwner(installation, owner) {
  return Number.isSafeInteger(installation?.id) && installation.id > 0 &&
    installation.account?.login?.toLowerCase() === owner.toLowerCase();
}

export async function repositoryInstallation(env, repository, fetchImpl, includeSetup = false) {
  const {appId,privateKey}=githubAppCredentials(env,repository);
  const appJwt = await createGithubAppJwt(appId,privateKey);
  const headers = githubHeaders('Bearer '+appJwt);
  const request = path => fetchImpl(githubOrigin+path,{...requestOptions,headers,signal:AbortSignal.timeout(5000)});
  const [owner] = repository.split('/');
  const response = await request('/repos/'+repository+'/installation');
  if (response.ok) {
    const row = await response.json();
    if (!sameOwner(row,owner)) return {error:'The GitHub App returned an installation for a different account.'};
    const url = setupLink(row) ?? gitHubAppSettings;
    if (row.suspended_at) return {error:'The GitHub App installation is suspended. Ask an account owner to restore access.',setupUrl:url};
    return {installation:row,setupUrl:url};
  }
  if (response.status !== 404) return {error:'GitHub App access could not be checked. Try again or contact the Métis administrator.'};
  if (!includeSetup) return {error:'The GitHub App does not have access to this repository.'};

  const links = await Promise.allSettled([
    request('/orgs/'+owner+'/installation'), request('/users/'+owner+'/installation'), request('/app'),
  ]);
  const read = async index => links[index].status==='fulfilled' && links[index].value.ok
    ? links[index].value.json().catch(()=>null) : null;
  const [org,user,app] = await Promise.all([read(0),read(1),read(2)]);
  const accountInstall = [org,user].find(row=>sameOwner(row,owner));
  if(!accountInstall && app?.public===false && app.owner?.login?.toLowerCase()!==owner.toLowerCase())
    return {error:'The configured GitHub App is private to '+(app.owner?.login??'another account')+
      '. Ask the Métis administrator to connect a GitHub App that '+owner+' can install.',
      setupUrl:'https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app'};
  const url = setupLink(accountInstall) ?? setupLink({app_slug:app?.slug}) ?? gitHubAppSettings;
  return {
    error:accountInstall
      ? 'The GitHub App is installed on '+owner+' but does not have access to this repository. Add it to the installation’s repository access and retry.'
      : 'Install the Métis GitHub App on '+owner+' and grant it access to this repository. An account owner may need to approve the installation.',
    setupUrl:url,
  };
}

export async function githubTrackingOptions(repository, ref, token, fetchImpl) {
  const headers=githubHeaders(token?'Bearer '+token:null);
  const base=githubOrigin+'/repos/'+repository;
  const request=async path=>{
    try{
      const response=await fetchImpl(base+path,{...requestOptions,headers,signal:AbortSignal.timeout(5000)});
      return response.ok?await response.json():null;
    }catch{return null;}
  };
  const branch=ref.replace(/^refs\/heads\//,'');
  const branchPath=branch.split('/').map(encodeURIComponent).join('/');
  const [branchRef,reviews,firstPage]=await Promise.all([
    request('/git/ref/heads/'+branchPath),
    request('/pulls?state=all&per_page=3&base='+encodeURIComponent(branch)),
    request('/actions/workflows?per_page=100&page=1'),
  ]);
  const shas=[...new Set([branchRef?.object?.sha,...(Array.isArray(reviews)?reviews.map(row=>row.head?.sha):[])])]
    .filter(sha=>typeof sha==='string'&&/^[a-f0-9]{40}$/i.test(sha)).slice(0,4);
  const pages=Math.min(5,Math.ceil((firstPage?.total_count??0)/100));
  const [samples,additionalPages]=await Promise.all([Promise.all(shas.flatMap(sha=>[
    request('/commits/'+sha+'/check-runs?per_page=100'),
    request('/commits/'+sha+'/status'),
  ])),Promise.all(Array.from({length:Math.max(0,pages-1)},(_,index)=>request('/actions/workflows?per_page=100&page='+(index+2))))]);
  const workflows=[firstPage,...additionalPages].flatMap(page=>Array.isArray(page?.workflows)?page.workflows:[]);
  const names=values=>[...new Set(values.filter(name=>typeof name==='string'&&name.length>0&&name.length<=128&&!/[\x00-\x1f\x7f]/.test(name)))].sort((a,b)=>a.localeCompare(b));
  const checks=names(samples.flatMap(sample=>[
    ...(sample?.check_runs??[]).map(row=>row.name),
    ...(sample?.statuses??[]).map(row=>row.context),
  ]));
  return {
    checks,
    workflows:names(workflows.filter(row=>row.state==='active').map(row=>row.name)),
    checksAvailable:samples.some(Boolean),
    workflowsAvailable:!!firstPage&&additionalPages.every(Boolean)&&workflows.length>=(firstPage.total_count??0),
  };
}

export async function publicGithubTrackingOptions(repository,ref,fetchImpl){
  try{
    const response=await fetchImpl(githubOrigin+'/repos/'+repository,{...requestOptions,
      headers:githubHeaders(),signal:AbortSignal.timeout(5000)});
    if(!response.ok)return null;
    const metadata=await response.json();
    if(metadata.private!==false||metadata.full_name!==repository)return null;
    return githubTrackingOptions(repository,ref,null,fetchImpl);
  }catch{return null;}
}
