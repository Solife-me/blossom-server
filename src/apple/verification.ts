import { Environment, SignedDataVerifier, VerificationException, VerificationStatus } from "@apple/app-store-server-library";
import type { JWSTransactionDecodedPayload, ResponseBodyV2DecodedPayload } from "@apple/app-store-server-library";
import { Buffer } from "node:buffer";
import type { Config } from "../config/schema.ts";

export type AppleConfig = NonNullable<Config["storagePlans"]["apple"]>;

export const TASKIFY_BUNDLE_ID = "solife.me.Taskify.Native";
export const STORAGE_PRODUCT_ID = "solife.me.Taskify.Native.blossom.storage.30days";
export const STORAGE_DURATION_SECONDS = 2_592_000;
export const APPLE_TRANSACTION_ID_RE = /^[0-9]{1,64}$/;

export interface AppleVerifier {
  verifyAndDecodeTransaction(jws: string): Promise<JWSTransactionDecodedPayload>;
  verifyAndDecodeNotification(jws: string): Promise<ResponseBodyV2DecodedPayload>;
}

export async function createAppleVerifier(config: AppleConfig): Promise<AppleVerifier> {
  // DER from Apple's PKI repository, used solely for App Store signing chains.
  const root = await Deno.readFile(new URL("./apple-root-ca-g3.cer", import.meta.url));
  const environment = config.environment === "Production" ? Environment.PRODUCTION : Environment.SANDBOX;
  return new SignedDataVerifier([Buffer.from(root)], true, environment, TASKIFY_BUNDLE_ID, config.appAppleId);
}

export function isTemporaryVerificationFailure(error: unknown): boolean {
  return error instanceof VerificationException && error.status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE;
}
