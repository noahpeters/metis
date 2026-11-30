CREATE TABLE repository_registrations (
  binding TEXT PRIMARY KEY,
  settings_json TEXT NOT NULL CHECK(json_valid(settings_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE repository_registration_audit (
  binding TEXT NOT NULL,
  version INTEGER NOT NULL,
  settings_json TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (binding, version)
);
CREATE TRIGGER repository_registration_insert AFTER INSERT ON repository_registrations
BEGIN
  INSERT INTO repository_registration_audit VALUES (NEW.binding,NEW.version,NEW.settings_json,NEW.updated_by,NEW.updated_at);
END;
CREATE TRIGGER repository_registration_update AFTER UPDATE ON repository_registrations
BEGIN
  INSERT INTO repository_registration_audit VALUES (NEW.binding,NEW.version,NEW.settings_json,NEW.updated_by,NEW.updated_at);
END;
