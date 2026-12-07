// Makes a new key pair for signing the kban CLI (see apps/cli/src/signature.ts).
// Prints the public key, for UPDATE_PUBLIC_KEY in apps/cli/src/update.ts, and writes the private key to
// the file named on the command line (default cli-signing-key.pem), for the KBAN_CLI_SIGNING_KEY secret.
// Usage: bun scripts/cli-signing-key.ts [file]
import { existsSync, writeFileSync } from "node:fs";
import { generateSigningKey } from "../apps/cli/src/signature";

const file = process.argv[2] || "cli-signing-key.pem";
if (existsSync(file)) {
  console.error(`${file} already exists; not overwriting it.`);
  process.exit(1);
}
const { privateKeyPem, publicKey } = generateSigningKey();
writeFileSync(file, privateKeyPem, { mode: 0o600 });
console.log(`Private key: ${file}  (store it as the KBAN_CLI_SIGNING_KEY secret, then delete this file)`);
console.log(`Public key:  ${publicKey}  (set UPDATE_PUBLIC_KEY in apps/cli/src/update.ts to this)`);
