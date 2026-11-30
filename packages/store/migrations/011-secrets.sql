-- API keys entered in the web UI. Encrypted with AES-256-GCM under the data
-- directory's master key; only the last characters are kept in clear as a hint.
CREATE TABLE secrets (
  id TEXT PRIMARY KEY,
  iv BLOB NOT NULL,
  data BLOB NOT NULL,
  tag BLOB NOT NULL,
  hint TEXT NOT NULL,
  updated INTEGER NOT NULL
) STRICT;
-- Why a background planning request failed, in words the UI may show.
ALTER TABLE plan_requests ADD COLUMN error TEXT;
