export interface Choice { id: string; name: string; price?: number; dependsOn?: { groupId: string; variationId: string } }
export interface ChoiceGroup { id: string; name: string; min: number; max?: number; choices: Choice[] }
export interface ReviewItem {
  id: string; name: string; quantity: number; unitPrice: number;
  format: "none" | "variants" | "variantsV2"; variants: ChoiceGroup[]; addons: ChoiceGroup[];
  selectedVariants: Record<string, string>; selectedAddons: Record<string, string[]>;
  reuseConfirmed: boolean; blocked?: string;
}
export interface CartView {
  id?: string; restaurantId?: string; restaurant?: string; addressId?: string;
  items: { id: string; name: string; quantity: number; total?: number; variants: Record<string, string>; addons: Record<string, string[]>; validAddons: ChoiceGroup[] }[];
  pricing?: { subtotal: number; delivery: number; taxesAndCharges: number; packaging?: number; total: number; discount: number; coupon?: string };
  demo: boolean; checkedAt: number;
}
export interface CheckoutCoupon { code: string; title: string; description: string; eligible: boolean; reason?: string }
export interface ReviewDraft {
  id: string; version: number; expiresAt: number; owner: string; account: string; addressId: string; addressLabel?: string;
  restaurantId: string; restaurant: string; budget?: number; comparator?: "lt" | "lte"; items: ReviewItem[];
  status: "draft" | "verified" | "uncertain"; cart?: CartView; coupons: CheckoutCoupon[]; couponState?: "not_loaded" | "loaded" | "failed"; couponError?: string; warning?: string;
  ownedCartHash?: string; lastRequestId?: string; lastRequestHash?: string; pendingReplacement?: { token: string; cartHash: string; requestHash: string };
}
export interface ItemSelection { id: string; quantity: number; variants: Record<string,string>; addons: Record<string,string[]>; reuseConfirmed: boolean }
