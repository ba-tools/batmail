// The inbound module's public surface: other modules import only from here.
export type { RecordedAuthentication } from "./domain/authentication-results";
export { normalizeMailboxAddress } from "./domain/inbound-normalization";
export type { ParsedInboundEmail } from "./domain/raw-email";
