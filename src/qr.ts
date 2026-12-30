/**
 * Minimal local QR renderer wrapper. QR output is shown only to the local
 * operator for private SecureJoin invites; it is never logged or stored.
 */
// @ts-expect-error qrcode-terminal ships no type declarations
import qrcodeTerminal from "qrcode-terminal";

export function renderTerminalQr(text: string): string {
  let out = "";
  qrcodeTerminal.generate(text, { small: true }, (qr: string) => {
    out = qr;
  });
  return out;
}
