-- Cabinitron accepts one parent per native diff. Never choose between siblings
-- when a task has several direct Cabinitron prerequisites.
CREATE VIEW native_child_diff_parents AS
WITH candidates AS (
  SELECT d.task_id, parent.id AS dependency_id,
    CASE WHEN parent.recovered_review_json IS NOT NULL
      THEN json_extract(parent.recovered_review_json,'$.id')
      ELSE json_extract(run.result_json,'$.repository.publication.receipt.review.id') END AS review_id,
    CASE WHEN parent.recovered_review_json IS NOT NULL
      THEN json_extract(parent.recovered_review_json,'$.head')
      ELSE json_extract(run.result_json,'$.repository.publication.receipt.review.revision') END AS review_head
  FROM native_task_dependencies d
  JOIN native_tasks child ON child.id=d.task_id
  JOIN native_tasks parent ON parent.id=d.dependency_id
  JOIN standalone_tasks run ON run.id=(SELECT a.id FROM native_task_attempts a
    WHERE a.task_id=parent.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)
  WHERE json_extract(child.data_json,'$.repositoryBinding')='cabinitron'
    AND json_extract(parent.data_json,'$.repositoryBinding')='cabinitron'
    AND NOT EXISTS (SELECT 1 FROM native_task_dependencies other JOIN native_tasks p ON p.id=other.dependency_id
      WHERE other.task_id=child.id AND p.id!=parent.id AND json_extract(p.data_json,'$.repositoryBinding')='cabinitron')
    AND parent.scheduling_blocker_json IS NULL
    AND NOT EXISTS (SELECT 1 FROM native_rework_requests q WHERE q.task_id=parent.id AND q.state='queued')
    AND ((json_extract(parent.recovered_review_json,'$.attemptId')=run.id
      AND json_extract(parent.recovered_review_json,'$.state') IN ('in_review','awaiting_deployment','deployed'))
      OR (parent.recovered_review_json IS NULL AND run.state='completed'
        AND json_extract(run.result_json,'$.repository.publication.state')='published'
        AND json_extract(run.result_json,'$.repository.publication.receipt.adapter')='artifacts'
        AND json_extract(run.result_json,'$.repository.publication.receipt.repository')='from-trees/cabinitron'
        AND json_extract(run.result_json,'$.repository.publication.receipt.targetRef')='main'
        AND json_extract(run.result_json,'$.repository.publication.receipt.taskId')=parent.id
        AND json_extract(run.result_json,'$.repository.publication.receipt.attemptId')=run.id
        AND COALESCE(json_extract(run.result_json,'$.repository.publication.observation.review.state'),'open')!='closed'))
)
SELECT task_id,dependency_id,review_id,review_head FROM candidates
WHERE length(review_id)=32 AND review_id NOT GLOB '*[^0-9a-f]*'
  AND length(review_head)=40 AND review_head NOT GLOB '*[^0-9a-f]*';
