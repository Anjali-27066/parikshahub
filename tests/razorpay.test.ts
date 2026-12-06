import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isValidRefundAmount,
  isValidRefundResponse,
  verifyCheckoutSignature,
  verifyWebhookSignature
} from "../apps/api/src/razorpay.js";

describe("Razorpay signature verification", () => {
  it("verifies the order-and-payment checkout signature", () => {
    const secret = "razorpay-test-secret";
    const signature = createHmac("sha256", secret)
      .update("order_test123|pay_test456")
      .digest("hex");

    expect(verifyCheckoutSignature(secret, "order_test123", "pay_test456", signature)).toBe(true);
    expect(verifyCheckoutSignature(secret, "order_test123", "pay_other", signature)).toBe(false);
    expect(verifyCheckoutSignature(secret, "order_test123", "pay_test456", "bad")).toBe(false);
  });

  it("verifies webhook signatures over the exact raw body", () => {
    const secret = "razorpay-webhook-test-secret";
    const rawBody = Buffer.from('{"event":"payment.captured"}');
    const signature = createHmac("sha256", secret).update(rawBody).digest("hex");

    expect(verifyWebhookSignature(secret, rawBody, signature)).toBe(true);
    expect(verifyWebhookSignature(secret, Buffer.from('{ "event": "payment.captured" }'), signature)).toBe(false);
  });

  it("accepts only whole-paise refund amounts supported by the provider", () => {
    expect(isValidRefundAmount(100)).toBe(true);
    expect(isValidRefundAmount(99)).toBe(false);
    expect(isValidRefundAmount(100.5)).toBe(false);
    expect(isValidRefundAmount(Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it("checks a Razorpay refund response against the requested payment and amount", () => {
    const refund = { id: "rfnd_test123", payment_id: "pay_test456", amount: 100, status: "processed" };

    expect(isValidRefundResponse(refund, "pay_test456", 100)).toBe(true);
    expect(isValidRefundResponse(refund, "pay_other", 100)).toBe(false);
    expect(isValidRefundResponse(refund, "pay_test456", 200)).toBe(false);
  });
});
