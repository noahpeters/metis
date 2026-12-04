export function credentialLabel(observation) {
  if(!observation)return null;
  if(observation.available===false)return 'Credential diagnostics unavailable. Session health is unknown; check the credential service.';
  const labels={
    credential_wait:'Waiting for credentials. The broker has not reported a decision; session health is unknown.',
    credential_granted:'Credentials granted; checkout finished. This does not establish that Codex started.',
    credential_pool_busy:'No credential slot available. Check task status for bounded retry timing.',
    credential_validation_failed:'Credential validation failed. Check broker health and task retry status if this persists.',
    credential_reauthorization_required:'Sign-in required. Reauthorize affected configured sessions in the credential service; check task retry status.',
    credential_broker_unavailable:'Credential service unavailable. Check service health and connectivity.',
    credential_broker_unexpected_response:'Unrecognized credential response. Inspect broker compatibility; do not infer sign-in is required.',
  };
  return labels[observation.phase]??'Credential health unknown.';
}
