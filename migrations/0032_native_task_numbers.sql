-- Keep reservations after task deletion: numbers are never recycled. UUIDs
-- remain the integration identity. Equal timestamps are ordered by UUID.
ALTER TABLE native_tasks ADD COLUMN number INTEGER;
CREATE TABLE native_task_numbers (
  number INTEGER PRIMARY KEY AUTOINCREMENT CHECK(number BETWEEN 1 AND 9007199254740991),
  task_id TEXT NOT NULL UNIQUE
);
INSERT INTO native_task_numbers(task_id)
  SELECT id FROM native_tasks ORDER BY created_at,id;
UPDATE native_tasks SET number=(SELECT number FROM native_task_numbers WHERE task_id=native_tasks.id);
CREATE UNIQUE INDEX native_task_number ON native_tasks(number);

-- Allocation and assignment share the inserting statement's transaction. Old
-- clients can continue inserting UUIDs without knowing about task numbers.
CREATE TRIGGER native_task_number_input BEFORE INSERT ON native_tasks
WHEN NEW.number IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'Task numbers are automatically assigned');
END;
CREATE TRIGGER native_task_number_allocate AFTER INSERT ON native_tasks
BEGIN
  INSERT INTO native_task_numbers(task_id) VALUES(NEW.id)
    ON CONFLICT(task_id) DO NOTHING;
  UPDATE native_tasks SET number=(SELECT number FROM native_task_numbers WHERE task_id=NEW.id) WHERE id=NEW.id;
END;
CREATE TRIGGER native_task_number_immutable BEFORE UPDATE OF number ON native_tasks
WHEN OLD.number IS NOT NULL AND NEW.number IS NOT OLD.number
BEGIN
  SELECT RAISE(ABORT,'Task numbers are immutable');
END;
CREATE TRIGGER native_task_numbers_no_update BEFORE UPDATE ON native_task_numbers
BEGIN
  SELECT RAISE(ABORT,'Task number reservations are immutable');
END;
CREATE TRIGGER native_task_numbers_no_delete BEFORE DELETE ON native_task_numbers
BEGIN
  SELECT RAISE(ABORT,'Task number reservations are permanent');
END;
