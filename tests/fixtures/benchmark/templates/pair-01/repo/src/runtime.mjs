import {loadJobs, saveJobs} from "./store.mjs";

const active = new Map();

export async function startJob(job, adapter) {
  const jobs = await loadJobs();
  jobs.push({...job, state: "running"});
  await saveJobs(jobs);
  const child = await adapter.start(job);
  active.set(job.id, child);
  child.once("exit", async (code) => {
    const current = await loadJobs();
    const saved = current.find((entry) => entry.id === job.id);
    if (saved) saved.state = code === 0 ? "accepted" : "failed";
    await saveJobs(current);
    active.delete(job.id);
  });
  return {job_id: job.id, state: "running"};
}

export async function cancelJob(id) {
  active.get(id)?.kill();
  return {job_id: id, state: "cancelled"};
}
