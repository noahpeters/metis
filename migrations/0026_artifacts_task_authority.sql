-- Pin the trusted authoritative Artifacts remote when a native attempt is admitted.
ALTER TABLE native_task_attempts ADD COLUMN repository_authority_json TEXT;
