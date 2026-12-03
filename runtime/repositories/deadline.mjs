// The public registration range bounds inactivity for Workflow executions.
// Each container invocation also has its own hard wall-clock limit so it can
// checkpoint, return credentials and shut down before the RPC deadline.
export const repositorySliceTimeoutMs=600000;
export function repositoryExecutionTimeoutMs(config) {
  return Number.isInteger(config?.executionTimeoutMs)
    ? Math.max(1000,Math.min(config.executionTimeoutMs,config.readOnlyDiagnostic===true?2100000:600000)) : 90000;
}
export const repositoryLeaseSeconds=config=>config?.readOnlyDiagnostic===true?2700:1200;
export const repositoryCapabilitySeconds=config=>config?.readOnlyDiagnostic===true?3000:1800;
export function repositoryRequestTimeoutMs(config, sliced=false) {
  // Capture can set up two fresh workspaces and wait for the publisher and
  // its observation. The source and capture phases hold separate leases.
  return Math.max(600000,(sliced?repositorySliceTimeoutMs:repositoryExecutionTimeoutMs(config))+(config?.capture?840000:180000));
}
export function repositorySleepAfter(config,sliced=false) {
  return `${Math.ceil(repositoryRequestTimeoutMs(config,sliced)/60000)+2}m`;
}
