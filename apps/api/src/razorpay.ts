import { createHmac, timingSafeEqual } from "node:crypto";

function matchesSignature(secret: string, value: string | Buffer, signature: string) {
  if (!/^[\da-f]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(value).digest();
  const received = Buffer.from(signature, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function verifyCheckoutSignature(
  keySecret: string,
  orderId: string,
  paymentId: string,
  signature: string
) {
  return matchesSignature(keySecret, `${orderId}|${paymentId}`, signature);
}

export function verifyWebhookSignature(webhookSecret: string, rawBody: Buffer, signature: string) {
  return matchesSignature(webhookSecret, rawBody, signature);
}

export function isValidRefundAmount(amount: number) {
  return Number.isSafeInteger(amount) && amount >= 100 && amount <= 2_147_483_647;
}

export function isValidRefundResponse(
  refund: { id?: string; payment_id?: string; amount?: number; status?: string },
  paymentId: string,
  amount: number
) {
  return /^rfnd_[A-Za-z0-9]+$/.test(refund.id ?? "") &&
    refund.payment_id === paymentId &&
    refund.amount === amount &&
    ["pending", "processed", "failed"].includes(refund.status ?? "");
}
