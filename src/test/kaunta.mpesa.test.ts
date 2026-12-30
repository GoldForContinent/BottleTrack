// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isStkEnabled, queryDarajaResult, sendStkPush } from "@/lib/kaunta.mpesa.server";

const input = {
  phone: "254712345678",
  amount: 35,
  account: "bar-a",
  description: "MyKaunta 1-day prepaid package",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.stubEnv("MPESA_CONSUMER_KEY", "key");
  vi.stubEnv("MPESA_CONSUMER_SECRET", "secret");
  vi.stubEnv("MPESA_TILL", "123456");
  vi.stubEnv("MPESA_PASSPHRASE", "passphrase");
  vi.stubEnv("DARAJA_CALLBACK_URL", "https://example.test/api/public/pay/callback");
  vi.stubEnv("MPESA_STK_ENABLED", "true");
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("M-Pesa provider safety", () => {
  it("keeps STK opt-in", () => {
    vi.stubEnv("MPESA_STK_ENABLED", "false");
    expect(isStkEnabled()).toBe(false);
    vi.stubEnv("MPESA_STK_ENABLED", "true");
    expect(isStkEnabled()).toBe(true);
  });

  it("distinguishes a definite rejection from an uncertain network response", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(json({ access_token: "token" }))
      .mockResolvedValueOnce(json({ ResponseCode: "1", ResponseDescription: "Rejected" }, 400));
    await expect(sendStkPush(input)).rejects.toMatchObject({ ambiguous: false });

    fetchMock
      .mockResolvedValueOnce(json({ access_token: "token" }))
      .mockRejectedValueOnce(new TypeError("connection lost"));
    await expect(sendStkPush(input)).rejects.toMatchObject({ ambiguous: true });
  });

  it("requires the Daraja query to match checkout and result", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(json({ access_token: "token" }))
      .mockResolvedValueOnce(
        json({ ResponseCode: "0", ResultCode: "0", CheckoutRequestID: "other-checkout" }),
      );
    expect(await queryDarajaResult("wanted-checkout", 0)).toBeNull();

    fetchMock
      .mockResolvedValueOnce(json({ access_token: "token" }))
      .mockResolvedValueOnce(
        json({ ResponseCode: "0", ResultCode: "1", CheckoutRequestID: "wanted-checkout" }),
      );
    expect(await queryDarajaResult("wanted-checkout", 0)).toBeNull();

    fetchMock.mockResolvedValueOnce(json({ access_token: "token" })).mockResolvedValueOnce(
      json({
        ResponseCode: "0",
        ResultCode: "0",
        CheckoutRequestID: "wanted-checkout",
        CallbackMetadata: {
          Item: [{ Name: "MpesaReceiptNumber", Value: "QK123456" }],
        },
      }),
    );
    expect(await queryDarajaResult("wanted-checkout", 0)).toMatchObject({
      CheckoutRequestID: "wanted-checkout",
    });
  });
});
