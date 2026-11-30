# Metis agent instructions

- Keep this orchestrator small and provider-light. Do not introduce a multi-agent framework.
- Métis tasks are the source of truth for execution. A repository’s configured review service is the source of truth for published changes.
- Preserve the first-class blocked state. A blocker is not a failed run.
- Never push directly to a target repository's default branch, merge a pull request, or deploy it manually. Pull-request merges are human-only.
- Treat a merged change as incomplete until required deployment workflows succeed for the exact merge SHA.
- Never mutate production data or infrastructure.
- Prefer explicit state transitions and idempotent GitHub operations.
- Never log secrets, tokens, or full model prompts containing secrets.
- Run `npm run verify` before proposing a change.
