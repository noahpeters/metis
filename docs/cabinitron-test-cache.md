# Cabinitron test cache for Métis

The private runtime reads the fixed v3 manifest through the
`cabinitron-ci` Worker's named `CabinitronTestCache` entrypoint. The
entrypoint accepts no inputs and exposes one read method. Each new Cabinitron
execution slice gets its own bounded retrieval and temporary files. Cabinitron
CI remains responsible for publishing passing results to R2.

## Deployment order

1. Release the Cabinitron native review through its approved-main release. The
   private reader must be present before the Métis runtime release can bind it.
2. Release the Métis change through the established GitHub pipeline. The
   standard runner will retrieve and report the manifest, then run the normal
   Cabinitron checks when the image differs.
3. Before enabling reuse, validate a Cabinitron task runner using the same
   immutable image and system toolchain as the CI publisher. Set
   `METIS_CABINITRON_CI_IMAGE` in that verified runner image build to its CI
   image identity. The image must provide the publisher's user, Node and pnpm
   versions, and a private, available `/workspace/source` for the task. The
   standard Debian image cannot carry that identity. Cabinitron still hashes
   the exact Node build, platform, architecture, managed environment, lockfile,
   configuration, and per-file dependencies when it decides each hit.

## Metrics and acceptance

The attempt receipt and `get_execution_attempt` expose
`cabinitronTestCache`. The container also emits a structured
`cabinitron_test_cache` log with attempt and slice IDs. Each lookup reports
candidate count, hit count, miss count and hit percentage. The `shared` field
identifies remote lookup events. Execution events report the actual Vitest file
count and elapsed time. Extension package checks are outside the Vitest counts.
Retrieval reports status, age, entry count, duration, and separate runtime
compatibility failures.

After a full Cabinitron CI batch has published keys with the revised test
scripts, record a fresh real Métis attempt with the shared manifest and a
comparable run using `--no-cache`. Keep the source revision and test selection
the same and compare the reported lookup and execution events. Verify that
changing a dependency causes its affected test to execute, that expired or
invalid data runs normal tests, and that separate slices or concurrent
attempts report independent retrievals. Confirm that the default CI HTTP
entrypoint remains unavailable and the Métis binding has only the fixed read
method.
