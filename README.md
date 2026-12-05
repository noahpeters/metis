# Métis

Métis runs AI-assisted coding tasks on a hosted Codex runner. Create tasks,
set dependencies, and follow execution on the **Tasks** page. **Repositories**
manages the bindings that let tasks check out code and submit changes for
review. **Operations** shows the native task board. Published reviews stay
visible until Métis verifies integration and deployment.

- [Native task workspace](docs/native-task-workspace.md)
- [Métis in ChatGPT](docs/chatgpt-plugin.md)
- [Repository administration](docs/repository-administration.md)
- [Repository adapters](docs/repository-adapters.md)
- [Production operations](infra/production/README.md)

GitHub-backed repositories publish through GitHub pull requests. Artifacts-backed
repositories use their configured native review service.

## Development

Use Node 24 and run `npm ci`, `npm run verify`, and `npm run test:full-stack`.
Deployments run from the reviewed GitHub Actions workflow.
The **Métis checks** workflow runs tests and a read-only Terraform plan in parallel
for each PR or main push. Every main push can start checking immediately. The
**CI** workflow queues production releases as each push arrives and requires
both check jobs to pass for that exact main commit. Before applying infrastructure and
before deploying Workers, the workflow checks that the candidate contains the
last successful production revision and any later revision that began changing
production. A rejected older release needs a forward change on current main.
Task deployment evidence continues to require success for its exact merge SHA.

## GitHub intake retirement

Métis no longer polls GitHub Projects, consumes GitHub issue webhooks, or
dispatches issue work by posting Codex mentions. Create new work in **Tasks**.
Existing GitHub intake records remain in D1 for historical reference. Old
queued intake, dispatch, and revision messages are acknowledged without
execution. The GitHub App used to register repositories and publish pull
requests stays on the repository service.

### Task attachments

Open a task and choose files under **Attachments**. Each file can be up to 15 MB (15,728,640 bytes). Uploaded files stay with the task across planning, implementation, retries, and archival. A new worker receives the files present when its run starts. You can download the originals from the same panel.

Planners can read complete reference files and images, and can attach a specification, diagram, or other supporting file with the task file tools. Implementation receives the original bytes and completed planner files; downloads are checked against their SHA-256 digest before work starts. The release provisions the private `metis-task-attachments` R2 bucket. Its deployment identity needs permission to provision that bucket.
