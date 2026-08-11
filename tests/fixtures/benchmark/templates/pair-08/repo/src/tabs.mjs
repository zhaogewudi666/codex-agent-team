export function activateTab(tabs, targetId) {
  for (const tab of tabs) {
    if (tab.id === targetId) tab.selected = true;
  }
  return tabs;
}
