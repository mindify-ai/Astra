-- Astra Member levels (Sync, Pro, Max) and the no-card trial a new account starts with. `level` is null on the
-- free tier and for rows from before levels (read as Sync); `trial_ends_at` stays set once a trial was given, so a
-- trial is once per person.

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS level TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS trial_ends_at TEXT;
