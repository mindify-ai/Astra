-- Astra Pro through Stripe: one row per person who started a checkout. The relay never stores card details;
-- Stripe keeps those. `event_at` is the Stripe event time of the last applied change, so a late, older event
-- never overwrites a newer state.

CREATE TABLE IF NOT EXISTS subscriptions (
    person_id            TEXT PRIMARY KEY,
    customer_id          TEXT UNIQUE,
    subscription_id      TEXT,
    tier                 TEXT NOT NULL DEFAULT 'free',
    renews_at            TEXT,
    cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
    event_at             BIGINT NOT NULL DEFAULT 0,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
