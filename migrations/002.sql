CREATE TABLE IF NOT EXISTS invoice_challenges(
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  invoice TEXT NOT NULL,
  contact TEXT NOT NULL,
  email_mac TEXT NOT NULL,
  code_mac TEXT NOT NULL,
  expires INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS invoice_challenge_expiry ON invoice_challenges(expires);
