import type { DatabaseSync } from 'node:sqlite'

export function vaultSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE vault_entries (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('login', 'api_credential')),
      label TEXT NOT NULL,
      site_origin TEXT,
      username TEXT,
      has_totp INTEGER NOT NULL CHECK (has_totp IN (0, 1)),
      record_id TEXT NOT NULL UNIQUE,
      binding_hash TEXT NOT NULL,
      record_version INTEGER NOT NULL CHECK (record_version > 0),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      CHECK ((kind = 'login' AND username IS NOT NULL)
        OR (kind = 'api_credential' AND site_origin IS NULL AND username IS NULL AND has_totp = 0))
    ) STRICT;
    CREATE TABLE vault_operation_templates (
      id TEXT PRIMARY KEY,
      credential_id TEXT NOT NULL REFERENCES vault_entries(id) ON DELETE CASCADE,
      name TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      description TEXT NOT NULL,
      origin TEXT NOT NULL,
      method TEXT NOT NULL CHECK (method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
      path_template TEXT NOT NULL,
      auth_placement TEXT NOT NULL CHECK (auth_placement IN ('bearer_header', 'custom_header')),
      auth_header_name TEXT,
      param_specs TEXT NOT NULL CHECK (json_valid(param_specs) AND json_type(param_specs) = 'array'),
      output_fields TEXT NOT NULL CHECK (json_valid(output_fields) AND json_type(output_fields) = 'array' AND json_array_length(output_fields) > 0),
      granted INTEGER NOT NULL DEFAULT 0 CHECK (granted IN (0, 1)),
      version INTEGER NOT NULL CHECK (version > 0),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      CHECK ((auth_placement = 'custom_header') = (auth_header_name IS NOT NULL))
    ) STRICT;
    CREATE INDEX vault_templates_credential ON vault_operation_templates(credential_id);
    CREATE TRIGGER vault_template_api_create BEFORE INSERT ON vault_operation_templates
    WHEN NOT EXISTS (SELECT 1 FROM vault_entries WHERE id = NEW.credential_id AND kind = 'api_credential')
    BEGIN SELECT RAISE(ABORT, 'vault_template_credential_invalid'); END;
    CREATE TRIGGER vault_template_api_update BEFORE UPDATE OF credential_id ON vault_operation_templates
    WHEN NOT EXISTS (SELECT 1 FROM vault_entries WHERE id = NEW.credential_id AND kind = 'api_credential')
    BEGIN SELECT RAISE(ABORT, 'vault_template_credential_invalid'); END;
    CREATE TRIGGER vault_entry_kind_immutable BEFORE UPDATE OF kind ON vault_entries
    WHEN NEW.kind <> OLD.kind BEGIN SELECT RAISE(ABORT, 'vault_entry_kind_immutable'); END;
    PRAGMA user_version = 6;
  `)
}
