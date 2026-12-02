import type { Env } from "../types.js";
import { BillingError, signBillingPayment } from "./billing.js";
import {
  settleInternalX402Payment,
  verifyInternalX402Payment,
  type VerifiedInternalPayment,
} from "../middleware/x402.js";

export class TelegramPaymentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TelegramPaymentError";
  }
}

export async function prepareTelegramPayment(
  env: Env,
  operatorAddress: string,
  method: "POST",
  pathname: "/api/chat" | "/api/delegation/execute" | `/api/tools${string}`,
): Promise<VerifiedInternalPayment> {
  try {
    const { paymentSignature } = await signBillingPayment(env, operatorAddress, method, pathname);
    return await verifyInternalX402Payment(env, method, pathname, paymentSignature);
  } catch (err) {
    if (err instanceof BillingError) throw err;
    throw new TelegramPaymentError(
      `Telegram could not verify the required x402 payment: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export async function settleTelegramPayment(
  env: Env,
  payment: VerifiedInternalPayment,
  responseHeaders: Record<string, string> = {},
): Promise<void> {
  try {
    await settleInternalX402Payment(env, payment, responseHeaders);
  } catch (err) {
    throw new TelegramPaymentError(
      `Telegram request was processed, but its x402 payment could not be settled: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

export async function runTelegramPaid<T>(
  env: Env,
  operatorAddress: string,
  method: "POST",
  pathname: "/api/chat" | "/api/delegation/execute" | `/api/tools${string}`,
  operation: () => Promise<T>,
  responseHeaders: (result: T) => Record<string, string> = () => ({}),
): Promise<T> {
  const payment = await prepareTelegramPayment(env, operatorAddress, method, pathname);
  const result = await operation();
  await settleTelegramPayment(env, payment, responseHeaders(result));
  return result;
}

export function telegramPaymentErrorMessage(err: unknown): string | null {
  if (err instanceof BillingError) {
    if (err.code === "insufficient_deposit") {
      return "Your API deposit is too low for this request. Open the web app's payment panel and top up USDC on Base, then retry.";
    }
    return `Telegram payment could not be prepared: ${err.message}`;
  }
  if (err instanceof TelegramPaymentError) return err.message;
  return null;
}
