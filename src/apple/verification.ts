import { AppStoreServerAPIClient, Environment, SignedDataVerifier, VerificationException, VerificationStatus } from "@apple/app-store-server-library";
import type { JWSRenewalInfoDecodedPayload, JWSTransactionDecodedPayload, ResponseBodyV2DecodedPayload } from "@apple/app-store-server-library";
import { Buffer } from "node:buffer";
import { createPrivateKey } from "node:crypto";
import type { Config } from "../config/schema.ts";
import { TASKIFY_BUNDLE_ID } from "./catalog.ts";

export type AppleConfig = NonNullable<Config["storagePlans"]["apple"]>;

export interface AppleVerifier {
  verifyAndDecodeTransaction(jws: string): Promise<JWSTransactionDecodedPayload>;
  verifyAndDecodeNotification(jws: string): Promise<ResponseBodyV2DecodedPayload>;
  verifyAndDecodeRenewalInfo(jws: string): Promise<JWSRenewalInfoDecodedPayload>;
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

export async function createAppleAPI(config: AppleConfig) {
  const subscriptions = config.subscriptions;
  if (!subscriptions) return;
  const key = await Deno.readTextFile(subscriptions.privateKeyPath);
  const parsedKey = createPrivateKey(key);
  if (parsedKey.asymmetricKeyType !== "ec" || parsedKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("The App Store Server API key must be a P-256 private key");
  }
  const environment = config.environment === "Production" ? Environment.PRODUCTION : Environment.SANDBOX;
  return new AppStoreServerAPIClient(key, subscriptions.keyId, subscriptions.issuerId, TASKIFY_BUNDLE_ID, environment);
}
