ALTER TABLE native_planning_runs ADD COLUMN attachment_token TEXT;
CREATE UNIQUE INDEX native_plan_attachment_token ON native_planning_runs(attachment_token) WHERE attachment_token IS NOT NULL;
