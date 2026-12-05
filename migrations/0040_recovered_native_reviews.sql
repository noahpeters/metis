-- Operator recovery belongs to the task; the original execution receipt is immutable.
ALTER TABLE native_tasks ADD COLUMN recovered_review_json TEXT CHECK (recovered_review_json IS NULL OR json_valid(recovered_review_json));
ALTER TABLE native_tasks ADD COLUMN review_checked_at INTEGER;
CREATE UNIQUE INDEX native_recovered_review_id ON native_tasks(json_extract(recovered_review_json,'$.id')) WHERE recovered_review_json IS NOT NULL;
