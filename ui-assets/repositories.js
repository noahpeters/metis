const $=selector=>document.querySelector(selector);
const form=$('#repository-form'),dialog=$('#repository-dialog'),fields=form.elements;
const state={repositories:[],credentials:[],issueTargets:[],canManage:false};
let editing=null;

function el(tag,value,className){
  const node=document.createElement(tag);
  if(value!==undefined)node.textContent=value;
  if(className)node.className=className;
  return node;
}
async function api(body){
  const response=await fetch('/api/repository-registrations',body===undefined?undefined:{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
  });
  const result=await response.json();
  if(!response.ok)throw new Error(result.error?.message??'Repository request failed.');
  return result;
}
function credentialName(id){
  if(id==='github-app')return 'GitHub App';
  const entry=state.credentials.find(item=>item.id===id);
  return entry?.adapter==='artifacts'?'Cloudflare Artifacts · '+id.slice(10):'Protected · '+id.slice(10);
}
function render(){
  const table=$('#repository-table');
  table.replaceChildren();
  $('#add-repository').hidden=!state.canManage||!state.credentials.length;
  const issueList=$('#issue-intake');
  issueList.hidden=!state.issueTargets.length;
  $('#issue-repositories').replaceChildren(...state.issueTargets.map(name=>el('li',name)));
  if(!state.repositories.length){table.append(el('p','No native task repositories are registered.'));return;}
  const list=el('ul',undefined,'registration-list');
  for(const row of state.repositories){
    const item=el('li',undefined,'registration-item');
    const title=el('div',undefined,'registration-title');
    title.append(el('h2',row.repository),el('code',row.binding));
    const settings=el('dl',undefined,'registration-settings');
    for(const [label,value] of [['Branch',row.ref],['Credentials',credentialName(row.credentialBinding)],['Timeout',row.executionTimeoutMs/1000+' s']]){
      const group=el('div');
      group.append(el('dt',label),el('dd',value));
      settings.append(group);
    }
    if(row.codexEnvironment){
      const group=el('div'),description=el('dd'),link=el('a','Open environment');
      link.href=row.codexEnvironment;
      description.append(link);
      group.append(el('dt','Codex Cloud'),description);
      settings.append(group);
    }
    const actions=el('div',undefined,'registration-actions');
    actions.append(el('span',row.configured?'Configured':'Setup required','state-pill'));
    if(state.canManage){
      const button=el('button','Configure','secondary');
      button.type='button';
      button.setAttribute('aria-label','Configure '+row.binding);
      button.onclick=()=>open(row);
      actions.append(button);
    }
    item.append(title,settings,actions);
    list.append(item);
  }
  table.append(list);
}
async function refresh(message){
  try{
    Object.assign(state,await api());
    render();
    $('#repository-notice').textContent=message??(state.canManage?'':'Repository administrators can add or edit registrations.');
  }catch(error){$('#repository-notice').textContent=error.message;}
}
function applyCredential(){
  const entry=state.credentials.find(item=>item.id===fields.credentialBinding.value);
  if(!editing&&entry?.repository){
    fields.repository.value=entry.repository;
    fields.ref.value=entry.ref;
  }
  fields.repository.readOnly=!!editing||!!entry?.repository;
  fields.ref.readOnly=entry?.adapter==='artifacts';
}
function open(row=null){
  editing=row;
  form.reset();
  $('#repository-form-title').textContent=row?'Configure repository':'Add repository';
  $('#repository-form-error').textContent='';
  fields.credentialBinding.replaceChildren(...state.credentials.map(item=>new Option(credentialName(item.id),item.id)));
  fields.credentialBinding.disabled=!!row;
  fields.binding.readOnly=!!row;
  if(row){
    for(const key of ['binding','repository','credentialBinding','ref','codexEnvironment'])fields[key].value=row[key]??'';
    fields.executionSeconds.value=row.executionTimeoutMs/1000;
    for(const name of ['requiredChecks','requiredDeploymentWorkflows'])fields[name].value=(row[name]??[]).join('\n');
  }
  applyCredential();
  dialog.showModal();
}
const lines=value=>value.split('\n').map(line=>line.trim()).filter(Boolean);
fields.credentialBinding.onchange=applyCredential;
$('#add-repository').onclick=()=>open();
$('#cancel-repository').onclick=()=>dialog.close();
form.onsubmit=async event=>{
  event.preventDefault();
  const save=$('#save-repository');
  save.disabled=true;
  $('#repository-form-error').textContent='';
  const value=Object.fromEntries(['binding','repository','credentialBinding','ref','codexEnvironment'].map(key=>[key,fields[key].value.trim()]));
  try{
    const result=await api({...value,executionTimeoutMs:Number(fields.executionSeconds.value)*1000,requiredChecks:lines(fields.requiredChecks.value),
      requiredDeploymentWorkflows:lines(fields.requiredDeploymentWorkflows.value),version:editing?.version??0});
    dialog.close();
    await refresh('Saved '+result.binding+'.');
  }catch(error){$('#repository-form-error').textContent=error.message;}
  finally{save.disabled=false;}
};
void refresh();
