# Production infrastructure

Terraform manages Cloudflare Access for the Métis administration site and the\ndedicated MCP hostname. The production UI Worker receives its MCP audience,\nissuer and operator from the applied Terraform configuration. Wrangler
configuration describes the control-plane Worker, UI, private Codex runtime,
repository service, existing D1 database, and queue bindings. Terraform creates the
shared planning queue before the control-plane Worker deploys. The planner and
implementer can each receive work while the other is busy.

The GitHub Actions production workflow applies D1 migrations and deploys the
Workers after a human merge. Pull requests run application checks and a
read-only Terraform plan. Use the exact merge SHA to verify deployment.

Repository registration and administrator setup are documented in
[Repository administration](../../docs/repository-administration.md).
For existing runner, broker, and GitHub App credentials, see
[Repository adapter operations](../../docs/repository-adapters-operations.md).

The legacy GitHub intake secrets are unused by the control plane. Any cleanup
of an external webhook subscription or previously provisioned secrets is a
separate infrastructure change. Keep the repository service’s GitHub App
bindings for native GitHub task publication.
