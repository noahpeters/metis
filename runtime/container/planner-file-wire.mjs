import {createInterface} from 'node:readline';
export async function readlineInterface(tools){
  for await(const line of createInterface({input:process.stdin})){
    let m;
    try{
      m=JSON.parse(line);
      if(m.id===undefined)continue;
      let result;
      if(m.method==='initialize')result={protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'metis-task-files',version:'1'}};
      else if(m.method==='tools/list')result={tools:tools.catalog};
      else if(m.method==='tools/call'){
        try{result={content:[{type:'text',text:JSON.stringify(await tools.call(m.params.name,m.params.arguments??{}))}]};}
        catch(e){result={isError:true,content:[{type:'text',text:e.message.startsWith('ENOENT')?'File is unavailable.':e.message}]};}
      }else if(m.method==='ping')result={};
      else{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'Unknown method'}})+'\n');continue;}
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\n');
    }catch{process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m?.id??null,error:{code:-32600,message:'Invalid request'}})+'\n');}
  }
  await tools.complete();
}
