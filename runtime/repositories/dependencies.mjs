import {spawn} from 'node:child_process';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {npmRegistrySandboxOverrides} from '../container/execute.mjs';

async function installCommand(workspace){
  const names=new Set(await readdir(workspace));
  if(!names.has('package.json')&&!names.has('pnpm-workspace.yaml'))return null;
  const manifest=names.has('package.json')?JSON.parse(await readFile(join(workspace,'package.json'),'utf8')):{};
  const manager=manifest.packageManager?.split('@')[0];
  if(manager&&!['npm','pnpm'].includes(manager))return null;
  if(manager==='pnpm'||(!manager&&(names.has('pnpm-lock.yaml')||names.has('pnpm-workspace.yaml')))){
    return ['pnpm','install',names.has('pnpm-lock.yaml')?'--frozen-lockfile':'--lockfile=false'];
  }
  if(!manager&&['yarn.lock','bun.lock','bun.lockb'].some(name=>names.has(name)))return null;
  const locked=names.has('npm-shrinkwrap.json')||names.has('package-lock.json');
  return ['npm',...(locked?['ci']:['install','--no-package-lock']),'--no-audit','--no-fund'];
}

export async function installRepositoryDependencies(workspace,{timeoutMs=90_000,setupCommands=[],pnpmStore}={}){
  let home;
  try{
    const command=await installCommand(workspace);
    if(!command)return null;
    // An operator-supplied full install has already completed in setup().
    if(setupCommands.some(args=>args.length===2&&args[0]===command[0]&&
      (args[1]==='ci'||args[1]==='install')))return {command:command[0]+' setup command',ok:true};
    home=await mkdtemp(join(tmpdir(),'metis-dependencies-'));
    const policy=[...npmRegistrySandboxOverrides,'projects.'+JSON.stringify(workspace)+'.trust_level="untrusted"'];
    const args=['sandbox','--permission-profile','metis-npm',...policy.flatMap(value=>['-c',value]),'-C',workspace,'--',...command];
    const ok=await new Promise((resolve,reject)=>{
      const child=spawn('codex',args,{cwd:workspace,detached:true,stdio:'ignore',env:{
        PATH:process.env.PATH,HOME:home,CODEX_HOME:home,CI:'true',npm_config_cache:join(home,'cache'),
        ...(pnpmStore?{pnpm_config_store_dir:pnpmStore}:{}),
      }});
      const timer=setTimeout(()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch{/* already exited */}},timeoutMs);
      child.once('error',error=>{clearTimeout(timer);reject(error);});
      child.once('close',code=>{clearTimeout(timer);resolve(code===0);});
    });
    return {command:command.join(' '),ok};
  }catch{
    // A task can repair an invalid manifest or failed install in its own turn.
    return {command:'dependency setup',ok:false};
  }finally{
    if(home)await rm(home,{recursive:true,force:true});
  }
}
