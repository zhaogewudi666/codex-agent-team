let rows = [];

export async function loadJobs() {
  return structuredClone(rows);
}

export async function saveJobs(next) {
  await new Promise((resolve) => setTimeout(resolve, 2));
  rows = structuredClone(next);
}
