import { z } from "zod";

export const TASKIFY_BUNDLE_ID = "solife.me.Taskify.Native";
const PRODUCT_PREFIX = TASKIFY_BUNDLE_ID + ".blossom.storage.";
export const STORAGE_PRODUCT_ID = PRODUCT_PREFIX + "30days";
export const STORAGE_DURATION_SECONDS = 2_592_000;
export const APPLE_TRANSACTION_ID_RE = /^[0-9]{1,64}$/;

export interface SubscriptionProduct {
  planId: string;
  planName: string;
  bytes: number;
  billingPeriod: "month" | "year";
}

export const SUBSCRIPTION_PRODUCTS = new Map<string, SubscriptionProduct>([
  [PRODUCT_PREFIX + "standard.yearly", { planId: "7ed795c3-c10a-44fc-9e35-2011b45b7a65", planName: "Standard", bytes: 1_000_000_000, billingPeriod: "year" }],
  [PRODUCT_PREFIX + "plus.yearly", { planId: "f9c6d33e-a5aa-4f45-9d2c-099945ef9520", planName: "Plus", bytes: 5_000_000_000, billingPeriod: "year" }],
  [PRODUCT_PREFIX + "pro.monthly", { planId: "2710c881-a736-4c3f-8ff9-c70564c024fc", planName: "Pro", bytes: 10_000_000_000, billingPeriod: "month" }],
  [PRODUCT_PREFIX + "pro.yearly", { planId: "2710c881-a736-4c3f-8ff9-c70564c024fc", planName: "Pro", bytes: 10_000_000_000, billingPeriod: "year" }],
  [PRODUCT_PREFIX + "25gb.monthly", { planId: "bfbd2328-5b22-4e47-a441-a3c71e5e3bf9", planName: "25gb", bytes: 25_000_000_000, billingPeriod: "month" }],
  [PRODUCT_PREFIX + "25gb.yearly", { planId: "bfbd2328-5b22-4e47-a441-a3c71e5e3bf9", planName: "25gb", bytes: 25_000_000_000, billingPeriod: "year" }],
]);

export const appleEnvironment = z.enum(["Production", "Sandbox"]);
export const appleTransactionId = z.string().regex(APPLE_TRANSACTION_ID_RE);
export const appleAccountToken = z.uuid().transform((token) => token.toLowerCase());
export const appleTimestamp = z.number().int().positive();
