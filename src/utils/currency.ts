export function formatINR(value: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(value);
}

// Provider Food/menu adapters expose INR. Convert at the domain boundary;
// all budgets, order snapshots and comparisons use integer paise.
export function paise(inr: number): number {
  const value = Math.round(inr * 100);
  if (!Number.isFinite(inr) || inr < 0 || !Number.isSafeInteger(value)) throw new Error("Invalid INR amount.");
  return value;
}
export function fitsBudget(totalPaise: number, budgetPaise?: number, comparator: "lt" | "lte" = "lte"): boolean {
  return budgetPaise === undefined || (comparator === "lt" ? totalPaise < budgetPaise : totalPaise <= budgetPaise);
}
