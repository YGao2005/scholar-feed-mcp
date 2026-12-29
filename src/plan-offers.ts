/**
 * Limit messages without a plan offer, for callers whose app forbids offers (ChatGPT).
 *
 * The backend's limit messages name prices, trials and the pricing page. OpenAI's plugin rules
 * allow saying that a feature or a limit depends on the plan, and nothing that promotes an upgrade:
 * https://developers.openai.com/plugins/plugin-guidelines (5.1)
 */

import { getCurrentCreds } from "./http/credentials.js";

const OFFER = /\/pricing|\/need-more|upgrade|trial|credit|\$\d|\bPro\b/i;

export function planOffersAllowed(): boolean {
  return getCurrentCreds()?.noPlanOffers !== true;
}

/** `message` as it is, or a plain statement of the limit when it carries an offer we may not show. */
export function withoutPlanOffer(message: string, body: string): string {
  if (planOffersAllowed() || !OFFER.test(message)) return message;
  const wall = parse(body);
  if ((wall.error ?? wall.code) === "pro_required") {
    return "This feature is not part of this account's current plan, so the call did not run.";
  }
  if (wall.scope === "guest" || wall.scope === "anon") {
    return "The searches available without an account are used up for now, so the call did not run. Sign in to Scholar Feed to continue.";
  }
  const count = typeof wall.limit === "number" ? ` (${wall.limit})` : "";
  const resets =
    typeof wall.resets === "string" ? ` It resets on ${wall.resets}.` : "";
  return `This account has reached a limit of its current plan${count}, so the call did not run.${resets}`;
}

function parse(body: string): Record<string, unknown> {
  try {
    return (JSON.parse(body) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}
