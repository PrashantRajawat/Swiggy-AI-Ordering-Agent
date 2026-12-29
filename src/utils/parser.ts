import { Preferences } from "../models/user";

export function parseBudgetFromText(message: string): number | undefined {
  const budgetMatch = message.match(/(?:₹|\brs\.?|\binr|rupees?|budget(?: (?:of|to))?|under|below|up to|upto|less than)\s*(?:₹|rs\.?|inr)?\s*(\d{1,5}(?:\.\d{1,2})?)/i) ?? message.trim().match(/^(\d{1,5}(?:\.\d{1,2})?)$/);
  if (!budgetMatch) return undefined;
  const value = Number(budgetMatch[1]);
  return Number.isFinite(value) && value>0 ? value : undefined;
}

export function parseQuantityFromText(message: string): number | undefined {
  const qtyMatch = message.match(/(?:for|people|persons|serves?)\s*(\d+)/i);
  if (!qtyMatch) return undefined;
  const value = Number(qtyMatch[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return value;
}

export function mergePreferences(
  base: Partial<Preferences>,
  incoming: Partial<Preferences>,
): Partial<Preferences> {
  return {
    ...base,
    ...incoming,
    flavors: incoming.flavors ?? base.flavors ?? [],
    dislikes: incoming.dislikes ?? base.dislikes ?? [],
  };
}
