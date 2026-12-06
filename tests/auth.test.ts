import { describe, expect, it } from "vitest";
import { hashPassword, signAccessToken, verifyAccessToken, verifyPassword } from "../apps/api/src/auth.js";

describe("authentication primitives", () => {
  it("verifies the correct password and rejects incorrect passwords", async () => {
    const encoded = await hashPassword("assessment-password-2026");
    await expect(verifyPassword("assessment-password-2026", encoded)).resolves.toBe(true);
    await expect(verifyPassword("incorrect-password", encoded)).resolves.toBe(false);
  });

  it("accepts signed tokens and rejects tampered or expired tokens", () => {
    const secret = "local-test-secret-that-is-long-enough-123456";
    const token = signAccessToken(secret, {
      sub: "user-1",
      username: "admin",
      role: "administrator"
    });
    expect(verifyAccessToken(secret, token)?.role).toBe("administrator");

    const [header, payload, signature] = token.split(".");
    const tamperedSignature = `${signature[0] === "a" ? "b" : "a"}${signature.slice(1)}`;
    expect(verifyAccessToken(secret, `${header}.${payload}.${tamperedSignature}`)).toBeUndefined();
    expect(verifyAccessToken(secret, signAccessToken(secret, {
      sub: "user-1",
      username: "admin",
      role: "administrator"
    }, 0))).toBeUndefined();
  });
});
