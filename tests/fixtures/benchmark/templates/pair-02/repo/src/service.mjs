const notes = [];

export function createNote(input) {
  if (!input.title) return {status: 400, body: {error: "title_required"}};
  if (notes.some((entry) => entry.title === input.title)) return {status: 409, body: {error: "duplicate"}};
  const note = {id: String(notes.length + 1), ...input, createdAt: new Date(0).toISOString()};
  notes.push(note);
  return {status: 201, body: note};
}
