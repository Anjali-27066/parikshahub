CREATE TABLE objection_refunds (
  objection_id TEXT PRIMARY KEY REFERENCES answer_key_objections(id),
  payment_order_id TEXT NOT NULL REFERENCES payment_orders(order_id),
  payment_id TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 100),
  idempotency_key TEXT NOT NULL UNIQUE,
  razorpay_refund_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processed', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX objection_refunds_payment_order_id_idx
  ON objection_refunds (payment_order_id, status);
