# Repository administration

Open **Repositories** in Métis to see native task aliases, branches, and
credential bindings. Existing protected registrations appear automatically.

## Add a native task repository

1. Choose **Add repository** and select the credential binding.
   - **GitHub App** connects a repository covered by the repository service's
     configured App installation. Install the App on the repository first,
     with Contents, Pull requests, and Issues write permissions for native
     publication. Saving verifies the repository and branch with a short-lived
     GitHub installation token scoped to that repository.
   - **Protected** bindings come from existing enrollments. Cloudflare
     Artifacts bindings retain their authoritative repository, target branch,
     broker policy, and native review destination.
2. Set a task alias and target branch. You can adjust the runner timeout and
   name the GitHub checks or deployment workflows to track after publication.
3. Save, then select the alias in **Tasks → New task → Repository**. To change
   the repository or credential binding, create a separate alias. A pending
   task keeps the repository and branch recorded at admission. If that
   authority changes before execution or publication, the operation stops.
4. Run a small test task to verify checkout and publication through the
   configured review mechanism.

GitHub App installation, Artifacts broker enrollment, and private review
credentials are provisioned separately. The page offers existing bindings and
stores their names alongside repository settings.

## Codex execution

Native tasks use the hosted Métis runner and its Codex credential broker
binding. An optional Codex Cloud environment URL remains a reference link.
GitHub Issues and Projects do not create or update Métis tasks.

## Administration access

Set the encrypted REPOSITORY_ADMIN_EMAILS GitHub Actions secret for production
to a comma-separated list of verified From Trees email addresses. Without it,
signed-in operators can view registrations and select configured aliases while
changes are disabled. The control plane records each successful change with
its actor, version, and timestamp. Concurrent edits use the current version.
