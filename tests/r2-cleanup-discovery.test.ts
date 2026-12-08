import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  USERS,
  asUser,
  createDatabase,
  fixture,
  product,
  requestId,
  rpc,
} from "./helpers/database";

describe("durable logical cleanup discovery (PGlite)", () => {
  let db: PGlite, shop: string, otherShop: string, item: string, otherItem: string;
  const machine = "20000000-0000-4000-8000-000000000001",
    digest = "a".repeat(64);
  beforeAll(async () => {
    db = await createDatabase();
  });
  beforeEach(async () => {
    ({ shopId: shop, otherShopId: otherShop } = await fixture(db));
    item = (await product(db, shop)).id;
    otherItem = (await product(db, shop)).id;
    await db.query("insert into auth.users(id) values($1)", [machine]);
    await db.query("insert into pos_private.r2_photo_machine(user_id) values($1)", [machine]);
  });
  afterAll(async () => db.close());
  const list = (actor: string, s = shop, p = item) =>
    rpc<string[]>(db, actor, "r2_photo_pending_cleanup", [s, p]);
  async function commit(actor: string, expected: string | null) {
    const request = requestId(),
      attempt = requestId();
    await rpc(db, actor, "reserve_r2_photo", [shop, item, request, expected, digest, 100]);
    await rpc(db, machine, "begin_r2_photo_attempt", [
      request,
      attempt,
      actor,
      shop,
      item,
      expected,
      digest,
      100,
    ]);
    await rpc(db, machine, "finalize_r2_photo", [request, attempt]);
    return { request, attempt };
  }
  it("lists all and only the actor's logical pending receipts for this product and shop", async () => {
    expect(await list(USERS.owner)).toEqual([]);
    const a = await commit(USERS.owner, null);
    const b = await commit(USERS.owner, a.request);
    const c = await commit(USERS.owner, b.request);
    expect(await list(USERS.owner)).toEqual([b.request, c.request]);
    expect(await list(USERS.staff)).toEqual([]);
    expect(await list(USERS.owner, shop, otherItem)).toEqual([]);
    await expect(list(USERS.other)).rejects.toMatchObject({ code: "42501" });
    await expect(list(USERS.owner, otherShop)).rejects.toMatchObject({ code: "42501" });
    await expect(list(USERS.owner, shop, requestId())).rejects.toMatchObject({ code: "42501" });
    await expect(
      asUser(db, null, "select public.r2_photo_pending_cleanup($1,$2)", [shop, item], "anon"),
    ).rejects.toMatchObject({ code: "42501" });
    const text = JSON.stringify(await list(USERS.owner));
    expect(text).not.toContain(a.attempt);
    expect(text).not.toContain(b.attempt);
    expect(text).not.toContain(shop);
    await rpc(db, machine, "accept_r2_photo_cleanup", [a.attempt]);
    expect(await list(USERS.owner)).toEqual([c.request]);
    expect(
      (
        await db.query(
          "select version,attempt_id from public.r2_product_photos where product_id=$1",
          [item],
        )
      ).rows,
    ).toEqual([{ version: c.request, attempt_id: c.attempt }]);
    await db.query(
      "update public.shop_memberships set is_active=false,revoked_at=now() where shop_id=$1 and user_id=$2",
      [shop, USERS.owner],
    );
    await expect(list(USERS.owner)).rejects.toMatchObject({ code: "42501" });
    await expect(
      rpc(db, machine, "r2_photo_cleanup_for_request", [c.request, USERS.owner, shop]),
    ).resolves.toBeNull();
  });
});
