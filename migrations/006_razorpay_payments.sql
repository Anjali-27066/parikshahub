CREATE TABLE payment_orders (
  order_id TEXT PRIMARY KEY,
  applicant_id TEXT NOT NULL REFERENCES applicants(id),
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 100),
  currency TEXT NOT NULL CHECK (currency = 'INR'),
  status TEXT NOT NULL CHECK (status IN ('created', 'paid')),
  razorpay_payment_id TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ
);

CREATE INDEX payment_orders_applicant_id_idx ON payment_orders (applicant_id);
CREATE UNIQUE INDEX payment_orders_one_open_per_applicant_idx
  ON payment_orders (applicant_id)
  WHERE status = 'created';

CREATE TABLE payment_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
