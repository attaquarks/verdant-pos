import { readFile } from "node:fs/promises";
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

// A real PostgreSQL privilege/RLS/function fixture, not a provider or concurrency proof.
describe("R2 bound machine issuance and physical lookup", () => {
  let db: PGlite, shop: string, item: string, otherShop: string, otherItem: string;
  const machine = "20000000-0000-4000-8000-000000000001";
  const digest = "a".repeat(64);
  beforeAll(async () => {
    db = await createDatabase({ coreOnly: true });
    for (const name of ["202610280011_r2_photo_foundation.sql", "202610280012_r2_machine_gate.sql"])
      await db.exec(await readFile(new URL(`./fixtures/r2-sql/${name}`, import.meta.url), "utf8"));
  });
  beforeEach(async () => {
    ({ shopId: shop, otherShopId: otherShop } = await fixture(db));
    item = (await product(db, shop)).id;
    otherItem = (await product(db, otherShop, {}, USERS.other)).id;
    await db.query("insert into auth.users(id) values($1)", [machine]);
    await db.query("insert into pos_private.r2_photo_machine(user_id) values($1)", [machine]);
  });
  afterAll(async () => db.close());
  const reserve = (
    actor: string,
    s: string,
    p: string,
    id: string,
    expected: string | null = null,
  ) => rpc(db, actor, "reserve_r2_photo", [s, p, id, expected, digest, 100]);
  const args = (
    id: string,
    attempt: string,
    actor: string,
    s: string,
    p: string,
    expected: string | null = null,
  ) => [id, attempt, actor, s, p, expected, digest, 100];
  const begin = (
    id: string,
    attempt: string,
    actor: string,
    s: string,
    p: string,
    expected: string | null = null,
  ) => rpc(db, machine, "begin_r2_photo_attempt", args(id, attempt, actor, s, p, expected));
  const lookup = (actor: string, s: string, p: string, v: string, caller = machine) =>
    rpc(db, caller, "r2_photo_current_for_actor", [actor, s, p, v]);

  it("denies authenticated and anon physical access and issuance, including the bound overload", async () => {
    const id = requestId();
    await reserve(USERS.owner, shop, item, id);
    await expect(
      rpc(
        db,
        USERS.owner,
        "begin_r2_photo_attempt",
        args(id, requestId(), USERS.owner, shop, item),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      asUser(db, null, "select public.begin_r2_photo_attempt($1,$2)", [id, requestId()], "anon"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      asUser(db, null, "select attempt_id from public.r2_product_photos", [], "anon"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      asUser(db, USERS.owner, "select attempt_id from public.r2_product_photos"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(lookup(USERS.owner, shop, item, id, USERS.owner)).rejects.toMatchObject({
      code: "42501",
    });
  });
  it("binds every recorded intent field, rechecks membership and permits multiple authorized shops", async () => {
    const id = requestId(),
      second = requestId();
    await reserve(USERS.owner, shop, item, id);
    await reserve(USERS.other, otherShop, otherItem, second);
    for (const bad of [
      args(id, requestId(), USERS.other, shop, item),
      args(id, requestId(), USERS.owner, otherShop, item),
      args(id, requestId(), USERS.owner, shop, otherItem),
      args(id, requestId(), USERS.owner, shop, item, requestId()),
      [id, requestId(), USERS.owner, shop, item, null, "b".repeat(64), 100],
      [id, requestId(), USERS.owner, shop, item, null, digest, 101],
    ])
      await expect(rpc(db, machine, "begin_r2_photo_attempt", bad)).rejects.toMatchObject({
        code: "42501",
      });
    const a = requestId(),
      b = requestId();
    expect(await begin(id, a, USERS.owner, shop, item)).toEqual({
      attempt: a,
      key: `${shop}/${item}/${a}`,
    });
    expect(await begin(second, b, USERS.other, otherShop, otherItem)).toEqual({
      attempt: b,
      key: `${otherShop}/${otherItem}/${b}`,
    });
    await db.query(
      "update public.shop_memberships set is_active=false,revoked_at=now() where shop_id=$1 and user_id=$2",
      [shop, USERS.owner],
    );
    await expect(begin(id, requestId(), USERS.owner, shop, item)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      db.query("insert into public.shop_memberships(shop_id,user_id,role) values($1,$2,'staff')", [
        shop,
        machine,
      ]),
    ).rejects.toThrow(/machine cannot be a shop member/i);
  });
  it("works across 18 independently authorized fixture shops without a hardcoded tenant", async () => {
    for (let i = 0; i < 18; i++) {
      const actor = requestId();
      await db.query("insert into auth.users(id) values($1)", [actor]);
      const tenant = await rpc(db, actor, "create_shop", [
        `Fixture ${i}`,
        "USD",
        "UTC",
        requestId(),
      ]);
      const p = (await product(db, tenant.id, {}, actor)).id;
      const version = requestId(),
        physical = requestId();
      await reserve(actor, tenant.id, p, version);
      await begin(version, physical, actor, tenant.id, p);
      await rpc(db, machine, "finalize_r2_photo", [version, physical]);
      expect(await lookup(actor, tenant.id, p, version)).toMatchObject({
        shop: tenant.id,
        product: p,
        version,
        attempt: physical,
      });
    }
  });
  it("returns only current exact pair; stale versions, wrong shops and revoked actors cannot resolve", async () => {
    const v1 = requestId(),
      a1 = requestId(),
      v2 = requestId(),
      a2 = requestId();
    await reserve(USERS.owner, shop, item, v1);
    await begin(v1, a1, USERS.owner, shop, item);
    await rpc(db, machine, "finalize_r2_photo", [v1, a1]);
    expect(await lookup(USERS.owner, shop, item, v1)).toEqual({
      shop,
      product: item,
      version: v1,
      attempt: a1,
      key: `${shop}/${item}/${a1}`,
    });
    const logical = await asUser(
      db,
      USERS.owner,
      "select shop_id,product_id,version from public.r2_product_photos where product_id=$1",
      [item],
    );
    expect(logical.rows).toEqual([{ shop_id: shop, product_id: item, version: v1 }]);
    await expect(lookup(USERS.other, shop, item, v1)).rejects.toMatchObject({ code: "42501" });
    expect(await lookup(USERS.other, otherShop, item, v1)).toBeNull();
    await reserve(USERS.owner, shop, item, v2, v1);
    await begin(v2, a2, USERS.owner, shop, item, v1);
    await rpc(db, machine, "finalize_r2_photo", [v2, a2]);
    expect(await lookup(USERS.owner, shop, item, v1)).toBeNull();
    expect(await lookup(USERS.owner, shop, item, v2)).toMatchObject({ attempt: a2, version: v2 });
    await db.query(
      "update public.shop_memberships set is_active=false,revoked_at=now() where shop_id=$1 and user_id=$2",
      [shop, USERS.owner],
    );
    await expect(lookup(USERS.owner, shop, item, v2)).rejects.toMatchObject({ code: "42501" });
    expect(
      (
        await asUser(
          db,
          USERS.owner,
          "select shop_id,product_id,version from public.r2_product_photos",
        )
      ).rows,
    ).toEqual([]);
  });
  it("fences an older issued attempt and preserves the current version", async () => {
    const id = requestId(),
      old = requestId(),
      fresh = requestId();
    await reserve(USERS.owner, shop, item, id);
    await begin(id, old, USERS.owner, shop, item);
    await begin(id, fresh, USERS.owner, shop, item);
    await expect(rpc(db, machine, "finalize_r2_photo", [id, old])).rejects.toMatchObject({
      code: "23505",
    });
    await rpc(db, machine, "finalize_r2_photo", [id, fresh]);
    await expect(begin(id, requestId(), USERS.owner, shop, item)).rejects.toMatchObject({
      code: "42501",
    });
    expect(await lookup(USERS.owner, shop, item, id)).toMatchObject({ attempt: fresh });
  });
});
