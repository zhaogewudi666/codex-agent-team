export async function runClaim({job, lease, notify, work, clock}) {
  let leaseUntil = lease.expires_at;
  const timer = setInterval(async () => {
    leaseUntil = await lease.renew(job.id);
  }, 100);
  try {
    const result = await work(job);
    if (clock.now() <= leaseUntil) await notify({job_id: job.id, result});
    return result;
  } finally {
    clearInterval(timer);
  }
}
