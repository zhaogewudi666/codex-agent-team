export function renderTaskList(items) {
  return `<ul>${items.map((item) => `<li>${item.label}</li>`).join("")}</ul>`;
}
