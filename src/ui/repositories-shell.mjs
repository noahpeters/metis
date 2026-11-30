export function repositoriesShell(){
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Repositories · metis</title><link rel="stylesheet" href="/app.css"></head><body>
<a class="skip" href="#main">Skip to content</a>
<header><strong>metis</strong><nav aria-label="Main"><a href="/">Operations</a><a href="/tasks">Tasks</a><a href="/repositories" aria-current="page">Repositories</a></nav></header>
<main id="main" class="task-workspace repository-admin">
<div class="task-heading"><div><h1>Repositories</h1><p>Connect repositories and configure how Métis runs their tasks.</p></div><button type="button" id="add-repository" hidden>Add repository</button></div>
<p id="repository-notice" role="status" aria-live="polite">Loading repositories…</p>
<div id="repository-table"></div>
<section id="issue-intake" class="issue-enrollments" hidden><h2>GitHub issue intake</h2><p>These repositories are enrolled in the Issues and Projects scheduler.</p><ul id="issue-repositories"></ul></section>
</main>
<dialog id="repository-dialog" aria-labelledby="repository-form-title"><form id="repository-form">
<h2 id="repository-form-title">Add repository</h2>
<label for="registration-credential">Credential binding</label><select id="registration-credential" name="credentialBinding" required></select>
<p class="field-help" id="credential-hint">Choose an enrolled identity. GitHub App access is verified when the binding is saved.</p>
<div class="repository-form-grid">
<div><label for="registration-repo">Repository</label><input id="registration-repo" name="repository" placeholder="owner/repository" maxlength="201" required></div>
<div><label for="registration-alias">Task alias</label><input id="registration-alias" name="binding" placeholder="example" maxlength="64" pattern="[a-z][a-z0-9_\\-]{0,63}" required></div>
<div><label for="registration-branch">Target branch</label><input id="registration-branch" name="ref" maxlength="200" value="main" required></div>
<div><label for="registration-timeout">Execution timeout (seconds)</label><input id="registration-timeout" name="executionSeconds" type="number" min="1" max="600" value="90" required></div>
</div>
<label for="registration-environment">Codex Cloud environment URL</label><input id="registration-environment" name="codexEnvironment" type="url" placeholder="https://chatgpt.com/codex/…" maxlength="300">
<p class="field-help">Used as a setup reference for GitHub issue dispatch. Native tasks use the hosted Métis runner.</p>
<details class="repository-advanced"><summary>Checks and deployment tracking</summary>
<label for="registration-checks">Required check names</label><textarea id="registration-checks" name="requiredChecks" rows="2" placeholder="One name per line"></textarea>
<label for="registration-workflows">Deployment workflow names</label><textarea id="registration-workflows" name="requiredDeploymentWorkflows" rows="2" placeholder="One name per line"></textarea></details>
<p id="repository-form-error" role="alert"></p>
<div class="dialog-actions"><button class="secondary" id="cancel-repository" type="button">Cancel</button><button id="save-repository" type="submit">Save repository</button></div>
</form></dialog>
<script type="module" src="/repositories.js"></script></body></html>`;
}
