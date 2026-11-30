export async function reviewBranchFor(changeId){
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(changeId));
  const hex=Array.from(new Uint8Array(digest).slice(0,20),byte=>byte.toString(16).padStart(2,'0')).join('');
  return 'codex/metis-'+hex;
}
