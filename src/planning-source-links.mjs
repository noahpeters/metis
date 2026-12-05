export function githubSourceLinks(inputs){
  const urls=new Set();
  for(const input of inputs){
    for(const match of String(input??'').matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+[^\s<>"'`\]\[)({}]*/g)){
      const url=match[0].split(/[?#]/)[0].replace(/[.,;:!]+$/,'').replace(/\/$/,'');
      // Review, issue and Actions links refer to other resources, not source trees.
      if(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\/(?:tree|blob)\/.*)?$/.test(url))urls.add(url);
    }
  }
  return [...urls];
}
