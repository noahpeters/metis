export function workspaceShell(page, nonce) {
  const titles = { dashboard: 'Dashboard', operations: 'Operations', tasks: 'Tasks', repositories: 'Repositories' };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="csp-nonce" nonce="${nonce}"><title>${titles[page]} · Métis</title><link rel="stylesheet" href="/build/assets/stylex.css"></head><body><div id="workspace" data-page="${page}"></div><script type="module" src="/build/assets/workspaces.js"></script></body></html>`;
}
