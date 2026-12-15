export type FixturePlatform = 'desktop-fixture' | 'android-emulator';
export type Product = { id: string; name: string; stock: string; price: string; version: string | null };
export type Catalog = { user: string; shop: string; items: Product[] };
export type SaleResult = { ok: true; data: { id: string; [key: string]: unknown } };
export class VerdantError extends Error { code: string; constructor(code: string, message: string); }
export function createVerdantClient(options: {
  platform: FixturePlatform;
  fetcher?: typeof fetch;
  newId: () => string;
  onSessionEnd?: () => void;
}): {
  signIn(email: string, password: string): Promise<Catalog>;
  catalog(): Promise<Catalog>;
  recordSale(item: Product, quantity: string, payment?: 'cash' | 'digital'): Promise<SaleResult>;
  retrySale(): Promise<SaleResult>;
  signOut(): void;
  hasPendingSale(): boolean;
};
