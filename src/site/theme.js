// Not a module: it runs before the first paint, so a saved theme does not flash.
try {
  const choice = localStorage.getItem('factory-theme');
  if (choice) document.documentElement.dataset.theme = choice;
} catch {
  // Storage is blocked: follow the browser.
}
