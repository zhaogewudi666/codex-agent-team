const claims = new Map();

export function claim(jobId, workerId, now) {
  const current = claims.get(jobId);
  if (current && current.expires_at > now) return null;
  const next = {job_id: jobId, worker_id: workerId, expires_at: now + 200};
  claims.set(jobId, next);
  return next;
}

export function renew(jobId, workerId, now) {
  const current = claims.get(jobId);
  if (!current || current.worker_id !== workerId) throw new Error("claim_lost");
  current.expires_at = now + 200;
  return current.expires_at;
}
