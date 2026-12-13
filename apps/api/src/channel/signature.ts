import { createHmac, timingSafeEqual } from "node:crypto"

/** Checks `sha256=<hmac>` over `${timestamp}.${rawBody}`. */
export function isValidSignature(
  secret: string,
  timestamp: string | undefined,
  signature: string | undefined,
  rawBody: string,
): boolean {
  if (!timestamp || !signature) return false
  const expected = Buffer.from(
    `sha256=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`,
  )
  const received = Buffer.from(signature)
  // timingSafeEqual throws on different lengths, so compare lengths first.
  return received.length === expected.length && timingSafeEqual(received, expected)
}
