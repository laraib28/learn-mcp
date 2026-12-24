// `npm run sso:link` registers a company's identity provider; `npm run sso:link -- verify` checks
// its DNS record. Settings come from .env.sso, which is git-ignored.
import { linkSso } from "./sso-linking.ts";

const command = process.argv[2] === "verify" ? "verify" : "register";

linkSso(command, process.env, (url, init) => fetch(url, init), (line) => console.log(line)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Nothing was changed.");
  process.exitCode = 1;
});
