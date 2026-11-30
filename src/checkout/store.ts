import { db } from "../memory/sqlite";
import { ReviewDraft } from "./types";
db.exec(`CREATE TABLE IF NOT EXISTS checkout_reviews (id TEXT PRIMARY KEY, owner TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS reviews_owner ON checkout_reviews(owner);`);
export function saveReview(draft: ReviewDraft): void {
  db.prepare("DELETE FROM checkout_reviews WHERE expires<?").run(Date.now());
  db.prepare("INSERT INTO checkout_reviews VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,expires=excluded.expires")
    .run(draft.id,draft.owner,JSON.stringify(draft),draft.expiresAt);
}
export function loadReview(owner: string,id: string): ReviewDraft | undefined {
  const row = db.prepare("SELECT payload FROM checkout_reviews WHERE id=? AND owner=? AND expires>?").get(id,owner,Date.now()) as {payload:string}|undefined;
  return row ? JSON.parse(row.payload) : undefined;
}
// Internal fields never cross the API boundary.
export function publicReview(draft: ReviewDraft) {
  const { owner,account,ownedCartHash,pendingReplacement,lastRequestId,lastRequestHash,...view } = draft;
  return view;
}
