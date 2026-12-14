-- Astra credit: what each person may spend on Claude through the relay's gateway (`/v1/llm/*`), in micro-USD
-- (one millionth of a US dollar). The relay pays Anthropic with its own key; a person's own keys never reach it.
-- Prompts and replies are never stored: `credit_usage` keeps token counts and cost only.

-- One row per person, made the first time they ask. `granted_micros` is the one-time grant; `used_micros` is
-- what was spent from it. The member columns hold the monthly allowance of an Astra Member for `member_period`
-- (`YYYY-MM`, UTC); a new month replaces them.
CREATE TABLE IF NOT EXISTS credit_accounts (
    person_id             TEXT PRIMARY KEY,
    granted_micros        BIGINT NOT NULL,
    used_micros           BIGINT NOT NULL DEFAULT 0,
    member_period         TEXT,
    member_granted_micros BIGINT NOT NULL DEFAULT 0,
    member_used_micros    BIGINT NOT NULL DEFAULT 0,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per request that was charged. `member_micros` is the part of `cost_micros` taken from the monthly
-- allowance. `estimated` marks a reply that was cut off before the provider reported its final token counts.
CREATE TABLE IF NOT EXISTS credit_usage (
    id                 TEXT PRIMARY KEY,
    person_id          TEXT NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    model              TEXT NOT NULL,
    input_tokens       BIGINT NOT NULL DEFAULT 0,
    output_tokens      BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens  BIGINT NOT NULL DEFAULT 0,
    cache_write_tokens BIGINT NOT NULL DEFAULT 0,
    cost_micros        BIGINT NOT NULL,
    member_micros      BIGINT NOT NULL DEFAULT 0,
    estimated          BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS credit_usage_person ON credit_usage (person_id, created_at DESC);

-- What was spent from one-time grants on each UTC day, for the daily budget.
CREATE TABLE IF NOT EXISTS credit_days (
    day          TEXT PRIMARY KEY,
    grant_micros BIGINT NOT NULL DEFAULT 0
);
