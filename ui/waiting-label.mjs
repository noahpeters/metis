// Display copy only; waiting reasons remain unchanged in API data and diagnostics.
export function waitingReasonLabel(reason, prefix = '') {
  if (reason === 'runtime_deployment') return 'Waiting for runtime deployment';
  if (reason === 'receipt_retry') return 'Waiting for Receipt';
  return reason ? prefix + reason.replaceAll('_', ' ') : '—';
}

export const taskStateLabel=state=>state==='plan_ready'?'Plan Ready':state;
