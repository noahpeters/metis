// Store timestamps only, never the grant or broker error text. The durable
// executeOnce receipt makes this timing stable across receipt delivery retries.
export async function timedCredentialWait(broker,requestId,clock=Date.now){
  const startedAtMs=clock();let grant;
  for(let attempt=0;attempt<3;attempt++){
    try{grant=await broker.waitForCredential(requestId, 30_000);break;}catch{}
  }
  return {grant,timing:{startedAtMs,endedAtMs:clock()}};
}
