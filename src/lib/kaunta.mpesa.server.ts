import "@tanstack/react-start/server-only";

type DarajaConfig = {
  base: string;
  consumerKey: string;
  consumerSecret: string;
  till: string;
  passphrase: string;
  callbackUrl: string;
};

type DarajaToken = { access_token?: string };
type DarajaQuery = {
  ResponseCode?: string;
  ResultCode?: string | number;
  CheckoutRequestID?: string;
  ResultDesc?: string;
  CallbackMetadata?: { Item?: { Name?: unknown; Value?: unknown }[] };
};
type DarajaPush = {
  ResponseCode?: string;
  CheckoutRequestID?: string;
  ResponseDescription?: string;
};

/** Distinguishes a definite provider rejection from an uncertain send result. */
export class StkPushError extends Error {
  readonly ambiguous: boolean;

  constructor(message: string, ambiguous: boolean) {
    super(message);
    this.name = "StkPushError";
    this.ambiguous = ambiguous;
  }
}

function config(): DarajaConfig | null {
  const consumerKey = process.env["MPESA_CONSUMER_KEY"];
  const consumerSecret = process.env["MPESA_CONSUMER_SECRET"];
  const till = process.env["MPESA_TILL"];
  const passphrase = process.env["MPESA_PASSPHRASE"];
  const callbackUrl = process.env["DARAJA_CALLBACK_URL"];
  if (!consumerKey || !consumerSecret || !till || !passphrase || !callbackUrl) return null;
  return {
    base:
      process.env["MPESA_ENV"] === "production"
        ? "https://api.safaricom.co.ke"
        : "https://sandbox.safaricom.co.ke",
    consumerKey,
    consumerSecret,
    till,
    passphrase,
    callbackUrl,
  };
}

function kenyaTimestamp() {
  return new Date(Date.now() + 3 * 60 * 60 * 1000)
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 14);
}

async function accessToken(settings: DarajaConfig): Promise<string | null> {
  const response = await fetch(`${settings.base}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: {
      Authorization: `Basic ${btoa(`${settings.consumerKey}:${settings.consumerSecret}`)}`,
    },
  });
  if (!response.ok) return null;
  const body = (await response.json()) as DarajaToken;
  return body.access_token ?? null;
}

function password(settings: DarajaConfig, timestamp: string) {
  return btoa(`${settings.till}${settings.passphrase}${timestamp}`);
}

/** STK is opt-in. The default deployment remains manual Pay Bill + admin review. */
export function isStkEnabled() {
  return process.env["MPESA_STK_ENABLED"] === "true" && config() !== null;
}

export function assertStkEnabled() {
  if (process.env["MPESA_STK_ENABLED"] !== "true") {
    throw new Error("M-Pesa prompts are disabled. Use Pay Bill and wait for admin approval.");
  }
  if (!config()) throw new Error("M-Pesa prompts are not configured yet.");
}

export async function sendStkPush(input: {
  phone: string;
  amount: number;
  account: string;
  description: string;
}): Promise<string> {
  assertStkEnabled();
  const settings = config();
  if (!settings) throw new Error("M-Pesa prompts are not configured yet.");
  let token: string | null;
  try {
    token = await accessToken(settings);
  } catch {
    // No STK request was sent on this path, so the pending row can be failed.
    throw new StkPushError("M-Pesa sign-in failed.", false);
  }
  if (!token) throw new StkPushError("M-Pesa sign-in failed.", false);
  const timestamp = kenyaTimestamp();
  let response: Response;
  try {
    response = await fetch(`${settings.base}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        BusinessShortCode: settings.till,
        Password: password(settings, timestamp),
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: input.amount,
        PartyA: input.phone,
        PartyB: settings.till,
        PhoneNumber: input.phone,
        CallBackURL: settings.callbackUrl,
        AccountReference: input.account.slice(0, 12),
        TransactionDesc: input.description.slice(0, 100),
      }),
    });
  } catch {
    throw new StkPushError(
      "M-Pesa did not return a response; the prompt may have been sent.",
      true,
    );
  }
  let result: DarajaPush;
  try {
    result = (await response.json()) as DarajaPush;
  } catch {
    throw new StkPushError("M-Pesa returned an unreadable response.", true);
  }
  const explicitRejection =
    result.ResponseCode !== undefined &&
    String(result.ResponseCode) !== "0" &&
    !result.CheckoutRequestID;
  if (explicitRejection) {
    throw new StkPushError(result.ResponseDescription || "M-Pesa rejected the prompt.", false);
  }
  if (!response.ok || String(result.ResponseCode) !== "0" || !result.CheckoutRequestID) {
    throw new StkPushError(
      "M-Pesa returned an incomplete response; the prompt may have been sent.",
      true,
    );
  }
  return result.CheckoutRequestID;
}

/** Query Daraja directly. The callback is not proof of payment by itself: the
 * response must belong to the same checkout and have the same result code. */
export async function queryDarajaResult(
  checkoutId: string,
  resultCode: number,
): Promise<DarajaQuery | null> {
  const settings = config();
  if (!settings) return null;
  const token = await accessToken(settings);
  if (!token) return null;
  const timestamp = kenyaTimestamp();
  const response = await fetch(`${settings.base}/mpesa/stkpushquery/v1/query`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      BusinessShortCode: settings.till,
      Password: password(settings, timestamp),
      Timestamp: timestamp,
      CheckoutRequestID: checkoutId,
    }),
  });
  if (!response.ok) return null;
  const body = (await response.json()) as DarajaQuery;
  if (
    String(body.ResponseCode) !== "0" ||
    String(body.ResultCode) !== String(resultCode) ||
    body.CheckoutRequestID !== checkoutId
  ) {
    return null;
  }
  return body;
}

/** Boolean form retained for small server-side callers and tests. */
export async function verifyDarajaResult(checkoutId: string, resultCode: number) {
  return (await queryDarajaResult(checkoutId, resultCode)) !== null;
}
