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

// Real PostgreSQL execution through PGlite, initialized with core 0001-0003
// ONLY. Hosted auth, PostgREST, network behavior and multi-connection locking
// are not emulated. No R2 service exists; the machine is a fixture-only auth user.
describe("R2 photo foundation after core migrations", () => {
  let db: PGlite;
  let shop: string;
  let otherShop: string;
  let item: string;
  let otherItem: string;
  const digest = "a".repeat(64);
  const machine = "20000000-0000-4000-8000-000000000001";
  const publish = async (id: string) => {
    const attempt = requestId();
    await rpc(db, USERS.owner, "begin_r2_photo_attempt", [id, attempt]);
    await rpc(db, machine, "finalize_r2_photo", [id, attempt]);
  };
  const reserve = (
    user: string,
    id: string,
    options: {
      shop?: string;
      item?: string;
      expected?: string | null;
      digest?: string;
      size?: number;
    } = {},
  ) =>
    rpc(db, user, "reserve_r2_photo", [
      options.shop ?? shop,
      options.item ?? item,
      id,
      options.expected ?? null,
      options.digest ?? digest,
      options.size ?? 10,
    ]);
  beforeAll(async () => {
    db = await createDatabase({ coreOnly: true });
    await db.exec(
      await readFile(
        new URL("./fixtures/r2-sql/202610280011_r2_photo_foundation.sql", import.meta.url),
        "utf8",
      ),
    );
  });
  beforeEach(async () => {
    ({ shopId: shop, otherShopId: otherShop } = await fixture(db));
    await db.query("insert into auth.users(id) values($1)", [machine]);
    await db.query("insert into pos_private.r2_photo_machine(user_id) values($1)", [machine]);
    item = (await product(db, shop)).id;
    otherItem = (await product(db, otherShop, {}, USERS.other)).id;
  });
  afterAll(async () => {
    await db.close();
  });

  it("defaults to physical attempt capacity sized for 15 to 20 shops", async () => {
    const { rows } = await db.query(
      "select shop_limit, bucket_limit from pos_private.r2_photo_capacity where singleton",
    );
    expect(rows).toEqual([{ shop_limit: 200, bucket_limit: 4200 }]);
  });
  it("accounts for spare replacement slots and a 2 MiB tracked payload ceiling", () => {
    const perShop = 200;
    const global = 4200;
    const maxBytes = 2 * 1024 * 1024;
    expect(20 * perShop).toBe(4000);
    expect(global - 20 * perShop).toBe(200);
    // A global reserve does not create a spare in a shop already at 200.
    expect(perShop - 200).toBe(0);
    expect(perShop - 199).toBe(1);
    expect(global * maxBytes).toBe(8_808_038_400);
  });
  it("enforces the real 200 shop ceiling including abandoned and issued slots", async () => {
    const prior = requestId();
    await reserve(USERS.owner, prior);
    await db.query(
      `insert into pos_private.r2_photo_attempts(attempt_id, request_id, object_key, state, created_at)
       select gen_random_uuid(), $1, gen_random_uuid()::text, 'abandoned', now() - interval '2 days'
       from generate_series(1,199)`,
      [prior],
    );
    const last = requestId();
    await reserve(USERS.owner, last, { size: 2 * 1024 * 1024 });
    await rpc(db, USERS.owner, "begin_r2_photo_attempt", [last, requestId()]);
    const blocked = requestId();
    await reserve(USERS.owner, blocked);
    await expect(
      rpc(db, USERS.owner, "begin_r2_photo_attempt", [blocked, requestId()]),
    ).rejects.toThrow(/shop capacity/i);
    expect(
      (await db.query("select count(*)::int as n from pos_private.r2_photo_attempts")).rows,
    ).toEqual([{ n: 200 }]);
    await expect(reserve(USERS.owner, requestId(), { size: 2 * 1024 * 1024 + 1 })).rejects.toThrow(
      /invalid/i,
    );
  });
  it("enforces the real 4200 global ceiling across shops", async () => {
    const prior = requestId();
    await reserve(USERS.other, prior, { shop: otherShop, item: otherItem });
    // Synthetic historical abandoned attempts avoid unrelated daily limits.
    await db.query(
      `insert into pos_private.r2_photo_attempts(attempt_id, request_id, object_key, state, created_at)
       select gen_random_uuid(), $1, gen_random_uuid()::text, 'abandoned', now() - interval '2 days'
       from generate_series(1,4199)`,
      [prior],
    );
    const last = requestId();
    await reserve(USERS.owner, last);
    await rpc(db, USERS.owner, "begin_r2_photo_attempt", [last, requestId()]);
    const blocked = requestId();
    await reserve(USERS.owner, blocked);
    // Pending logical reservations without an issued physical attempt are not slots.
    expect(
      (await db.query("select count(*)::int as n from pos_private.r2_photo_attempts")).rows,
    ).toEqual([{ n: 4200 }]);
    await expect(
      rpc(db, USERS.owner, "begin_r2_photo_attempt", [blocked, requestId()]),
    ).rejects.toThrow(/bucket capacity/i);
  });
  it("allows a bound reservation and identical retry, but no ordinary caller can publish or modify it", async () => {
    const id = requestId();
    expect(await reserve(USERS.owner, id)).toEqual({ state: "pending" });
    expect(await reserve(USERS.owner, id)).toEqual({ state: "pending" });
    await expect(
      asUser(
        db,
        USERS.owner,
        "insert into public.r2_product_photos(shop_id,product_id,version) values ($1,$2,$3)",
        [shop, item, id],
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      asUser(
        db,
        USERS.owner,
        "update pos_private.r2_photo_requests set state='committed' where request_id=$1",
        [id],
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      asUser(db, USERS.owner, "select public.finalize_r2_photo($1,$2)", [id, requestId()]),
    ).rejects.toThrow(/machine identity/i);
    expect((await asUser(db, USERS.owner, "select * from public.r2_product_photos")).rows).toEqual(
      [],
    );
  });
  it("blocks other shops, unrelated product IDs, unauthenticated and revoked users", async () => {
    await expect(reserve(USERS.other, requestId())).rejects.toThrow(/membership/i);
    await expect(reserve(USERS.owner, requestId(), { item: otherItem })).rejects.toThrow(
      /unavailable/i,
    );
    await expect(
      reserve(USERS.owner, requestId(), { shop: otherShop, item: otherItem }),
    ).rejects.toThrow(/membership/i);
    await expect(
      asUser(
        db,
        null,
        "select public.reserve_r2_photo($1,$2,$3,null,$4,10)",
        [shop, item, requestId(), digest],
        "anon",
      ),
    ).rejects.toThrow(/permission denied/i);
    await db.query(
      "update public.shop_memberships set is_active=false,revoked_at=now() where shop_id=$1 and user_id=$2",
      [shop, USERS.staff],
    );
    await expect(reserve(USERS.staff, requestId())).rejects.toThrow(/membership/i);
  });
  it("binds request to actor, product, expected version, digest and length", async () => {
    const id = requestId();
    await reserve(USERS.owner, id);
    await expect(reserve(USERS.staff, id)).rejects.toThrow(/conflict/i);
    await expect(reserve(USERS.owner, id, { digest: "b".repeat(64) })).rejects.toThrow(/conflict/i);
    await expect(reserve(USERS.owner, id, { size: 11 })).rejects.toThrow(/conflict/i);
    await expect(reserve(USERS.owner, id, { expected: requestId() })).rejects.toThrow(/conflict/i);
    await expect(reserve(USERS.owner, requestId(), { digest: "not-a-digest" })).rejects.toThrow(
      /invalid/i,
    );
  });
  it("preserves a committed receipt after a later version is current", async () => {
    const previous = requestId();
    const current = requestId();
    await reserve(USERS.owner, previous);
    await publish(previous);
    await reserve(USERS.owner, current, { expected: previous });
    await publish(current);
    expect(await reserve(USERS.owner, previous)).toEqual({
      state: "committed",
      product: item,
      version: previous,
    });
    expect(
      (await asUser(db, USERS.owner, "select version from public.r2_product_photos")).rows,
    ).toEqual([{ version: current }]);
  });
  it("selects only active own-shop metadata and rejects a stale expected version", async () => {
    const version = requestId();
    await reserve(USERS.owner, version);
    await publish(version);
    expect(
      (await asUser(db, USERS.owner, "select version from public.r2_product_photos")).rows,
    ).toEqual([{ version }]);
    expect(
      (await asUser(db, USERS.other, "select version from public.r2_product_photos")).rows,
    ).toEqual([]);
    await expect(reserve(USERS.owner, requestId())).rejects.toThrow(/changed/i);
    expect(await reserve(USERS.owner, requestId(), { expected: version })).toEqual({
      state: "pending",
    });
    await db.query(
      "update public.shop_memberships set is_active=false,revoked_at=now() where shop_id=$1 and user_id=$2",
      [shop, USERS.staff],
    );
    expect(
      (await asUser(db, USERS.staff, "select version from public.r2_product_photos")).rows,
    ).toEqual([]);
  });
});
