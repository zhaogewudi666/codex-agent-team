export async function createNote(baseUrl, note, fetchImpl = fetch) {
  const response = await fetchImpl(`${baseUrl}/notes`, {
    method: "POST",
    headers: {"content-type": "application/json"},
    body: JSON.stringify(note)
  });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}
