// A deadline can end an accepted request while its process is still alive.
export function recoverableStoppedPoll(reason,poll) {
  return (reason==='container_process_exited'&&poll?.exit==='process_exited') ||
    (reason==='container_result_timeout'&&poll?.exit==='deadline'&&poll.accepted===true);
}
