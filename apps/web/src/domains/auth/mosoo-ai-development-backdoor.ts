import { isMosooAiDevelopmentBackdoorEmail } from "@mosoo/development-auth";

import { requestJson } from "@/platform/http/file-request";

// The server owns the authority: the backdoor endpoint is mounted only on a
// loopback origin or when MOSOO_DEV_BACKDOOR=true forces it. An @mosoo.ai
// address is just the trigger to try it — when the endpoint answers 404 the
// caller falls back to the normal OTP flow.
export function shouldUseMosooAiDevelopmentBackdoor(email: string): boolean {
  return isMosooAiDevelopmentBackdoorEmail(email);
}

export async function signInWithMosooAiDevelopmentBackdoor(email: string): Promise<void> {
  await requestJson("/auth/development-backdoor/mosoo-ai-login", {
    bodyJson: { email: email.trim() },
    method: "POST",
  });
}
