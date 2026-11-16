const notes = new Map();
let nextId = 1;

export function list() {
  return [...notes.values()];
}

export function add(text) {
  const note = { id: nextId++, text, createdAt: new Date().toISOString() };
  notes.set(note.id, note);
  return note;
}

export function remove(id) {
  return notes.delete(id);
}
