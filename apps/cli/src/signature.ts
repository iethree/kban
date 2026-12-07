/**
 * Signed CLI releases. The deploy signs each build of the CLI with an Ed25519 key kept as a CI secret
 * (scripts/build-client.ts), and an installed CLI only replaces itself with a download whose signature
 * checks out against the public key built into it (UPDATE_PUBLIC_KEY in ./update.ts).
 *
 * The signature covers `kban <version>\n` followed by the script's bytes exactly as built, before the
 * Worker fills in its origin, so a server can't pass off one signed version as another.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

/** DER prefix that turns a raw 32-byte Ed25519 public key into an SPKI structure node:crypto can import. */
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The bytes a release's signature covers. */
export function releaseMessage(version: string, script: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(`kban ${version}\n`), script]);
}

function publicKeyObject(publicKey: string): KeyObject {
  const raw = Buffer.from(publicKey, "base64");
  if (raw.length !== 32) throw new Error("the public key isn't a base64 Ed25519 key");
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

/** True if `signature` (base64) is `publicKey`'s (base64, raw 32 bytes) signature of this version of the script. */
export function verifyRelease(version: string, script: Uint8Array, signature: string, publicKey: string): boolean {
  const sig = Buffer.from(signature.trim(), "base64");
  if (sig.length !== 64) return false;
  try {
    return verify(null, releaseMessage(version, script), publicKeyObject(publicKey), sig);
  } catch {
    return false;
  }
}

/** Signs this version of the script with a PEM (PKCS#8) Ed25519 private key; returns the base64 signature. */
export function signRelease(version: string, script: Uint8Array, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("the signing key isn't an Ed25519 key");
  return sign(null, releaseMessage(version, script), key).toString("base64");
}

/** The base64 raw public key for a PEM private key, in the form UPDATE_PUBLIC_KEY takes. */
export function publicKeyFor(privateKeyPem: string): string {
  const der = createPublicKey(createPrivateKey(privateKeyPem)).export({ format: "der", type: "spki" });
  return der.subarray(SPKI_PREFIX.length).toString("base64");
}

/** A new signing key pair: the private key as PEM, the public key as base64. */
export function generateSigningKey(): { privateKeyPem: string; publicKey: string } {
  const { privateKey } = generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  return { privateKeyPem, publicKey: publicKeyFor(privateKeyPem) };
}
