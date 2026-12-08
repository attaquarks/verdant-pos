import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  USERS,
  asUser,
  createDatabase,
  fixture,
  product,
  requestId,
  rpc,
} from "./helpers/database";

// Real PostgreSQL via one PGlite connection, not independent sessions. Does not
// prove lock scheduling, PostgREST/JWT validation, R2 PUT/DELETE, or byte checks.
describe("R2 photo transactional SQL", () => {
  let db: PGlite;
  let shop: string;
  let item: string;
  let other: string;
  const machine = "20000000-0000-4000-8000-000000000001";
  const digest = "a".repeat(64);
  const reserve = (id: string, expected: string | null = null, user: string = USERS.owner) =>
    rpc(db, user, "reserve_r2_photo", [shop, item, id, expected, digest, 100]);
  const begin = (id: string, attempt: string, user: string = USERS.owner) =>
    rpc(db, user, "begin_r2_photo_attempt", [id, attempt]);
  const finalize = (id: string, attempt: string, user: string = machine) =>
    rpc(db, user, "finalize_r2_photo", [id, attempt]);
  const abandon = (id: string, attempt: string, user: string = machine) =>
    rpc(db, user, "abandon_r2_photo_attempt", [id, attempt]);
  const next = (id: string, user: string = machine) =>
    rpc(db, user, "r2_photo_cleanup_for_request", [id, USERS.owner, shop]);
  const accept = (attempt: string, user: string = machine) =>
    rpc(db, user, "accept_r2_photo_cleanup", [attempt]);
  const commit = async (id: string, attempt: string, expected: string | null = null) => {
    await reserve(id, expected);
    await begin(id, attempt);
    return finalize(id, attempt);
  };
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
    ({ shopId: shop, otherShopId: other } = await fixture(db));
    await db.query("update pos_private.r2_photo_capacity set shop_limit=150,bucket_limit=400");
    item = (await product(db, shop)).id;
    await db.query("insert into auth.users(id) values ($1)", [machine]);
    // Privileged bootstrap fixture ONLY; no application-accessible provisioning RPC.
    await db.query("insert into pos_private.r2_photo_machine(user_id) values ($1)", [machine]);
  });
  afterAll(async () => db.close());

  it.each(["repeatable read", "serializable"])(
    "rejects reservation at %s without writing",
    async (isolation) => {
      const id = requestId();
      await expect(
        db.transaction(async (tx) => {
          await tx.exec(`set transaction isolation level ${isolation}`);
          await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [USERS.owner]);
          await tx.exec("set local role authenticated");
          return tx.query("select public.reserve_r2_photo($1,$2,$3,null,$4,100)", [
            shop,
            item,
            id,
            digest,
          ]);
        }),
      ).rejects.toMatchObject({
        code: "25001",
        message: "Photo reservation requires READ COMMITTED",
      });
      expect(
        (
          await db.query(
            "select request_id from pos_private.r2_photo_requests where request_id=$1",
            [id],
          )
        ).rows,
      ).toEqual([]);
    },
  );

  it("commits A → B → C, retains C, queues exact A and B and never queues C; no financial writes", async () => {
    const [a, b, c, aa, ba, ca] = Array.from({ length: 6 }, requestId);
    const before = await db.query(
      "select (select count(*) from public.sales) sales,(select count(*) from public.payments) payments,(select count(*) from public.inventory_movements) movements,(select current_stock from public.products where id=$1) stock",
      [item],
    );
    expect(await commit(a, aa)).toEqual({ product: item, version: a });
    expect(await commit(b, ba, a)).toEqual({ product: item, version: b });
    expect(await commit(c, ca, b)).toEqual({ product: item, version: c });
    expect(
      (
        await db.query(
          "select version,attempt_id from public.r2_product_photos where product_id=$1",
          [item],
        )
      ).rows,
    ).toEqual([{ version: c, attempt_id: ca }]);
    const cleanup = await db.query(
      "select c.attempt_id,a.object_key,c.state from pos_private.r2_photo_cleanup c join pos_private.r2_photo_attempts a using(attempt_id) order by c.created_at",
      [],
    );
    expect(cleanup.rows).toEqual([
      { attempt_id: aa, object_key: `${shop}/${item}/${aa}`, state: "pending" },
      { attempt_id: ba, object_key: `${shop}/${item}/${ba}`, state: "pending" },
    ]);
    expect(await next(b)).toEqual({ attempt: aa, key: `${shop}/${item}/${aa}` });
    await expect(accept(ca)).rejects.toThrow(/cleanup unavailable/i);
    expect(await accept(aa)).toEqual({ state: "accepted" });
    expect(await accept(aa)).toEqual({ state: "accepted" });
    expect(await next(c)).toEqual({ attempt: ba, key: `${shop}/${item}/${ba}` });
    await accept(ba);
    expect(await next(c)).toBeNull();
    expect(await finalize(a, aa)).toEqual({ product: item, version: a });
    expect(await reserve(a)).toEqual({ state: "committed", product: item, version: a });
    expect(
      (await db.query("select version from public.r2_product_photos where product_id=$1", [item]))
        .rows,
    ).toEqual([{ version: c }]);
    expect(
      await db.query(
        "select (select count(*) from public.sales) sales,(select count(*) from public.payments) payments,(select count(*) from public.inventory_movements) movements,(select current_stock from public.products where id=$1) stock",
        [item],
      ),
    ).toEqual(before);
  });

  it("rejects cross-actor, cross-shop, machine-as-customer, and untrusted machine claim spoofing", async () => {
    const id = requestId(),
      attempt = requestId();
    await reserve(id);
    await expect(begin(id, attempt, USERS.staff)).rejects.toThrow(/unavailable/i);
    await expect(reserve(requestId(), null, USERS.other)).rejects.toThrow(/membership/i);
    await expect(reserve(requestId(), null, machine)).rejects.toThrow(/membership/i);
    await begin(id, attempt);
    for (const u of [USERS.owner, USERS.staff, USERS.other, USERS.outsider]) {
      await expect(finalize(id, attempt, u)).rejects.toThrow(/machine/i);
      await expect(abandon(id, attempt, u)).rejects.toThrow(/machine/i);
      await expect(next(id, u)).rejects.toThrow(/machine/i);
      await expect(accept(attempt, u)).rejects.toThrow(/machine/i);
    }
    await expect(
      db.transaction(async (tx) => {
        await tx.query(
          "select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)",
          [
            USERS.owner,
            JSON.stringify({
              sub: USERS.owner,
              role: "authenticated",
              user_metadata: { machine_user_id: machine, is_machine: true },
            }),
          ],
        );
        await tx.exec("set local role authenticated");
        return tx.query("select public.finalize_r2_photo($1,$2)", [id, attempt]);
      }),
    ).rejects.toThrow(/machine/i);
    await expect(
      asUser(db, USERS.owner, "insert into pos_private.r2_photo_machine(user_id) values($1)", [
        USERS.owner,
      ]),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      asUser(
        db,
        null,
        "select public.r2_photo_cleanup_for_request($1,$2,$3)",
        [id, USERS.owner, shop],
        "anon",
      ),
    ).rejects.toThrow(/permission denied/i);
    // The core membership insert and privileged config assignment both guard
    // the non-member invariant, not just the RPC's runtime assertion.
    await expect(
      db.query("insert into public.shop_memberships(shop_id,user_id,role) values($1,$2,'staff')", [
        other,
        machine,
      ]),
    ).rejects.toThrow(/machine cannot be a shop member/i);
    await expect(
      db.query("update pos_private.r2_photo_machine set user_id=$1", [USERS.owner]),
    ).rejects.toThrow(/machine cannot be a shop member/i);
  });

  it("binds attempts permanently, forbids reissue, wrong request and abandoned terminal state", async () => {
    const a = requestId(),
      b = requestId(),
      aa = requestId(),
      ba = requestId();
    await reserve(a);
    await reserve(b);
    expect(await begin(a, aa)).toEqual({ attempt: aa, key: `${shop}/${item}/${aa}` });
    await expect(begin(a, aa)).rejects.toThrow(/duplicate/i);
    await expect(begin(b, aa)).rejects.toThrow(/duplicate/i);
    await begin(b, ba);
    await expect(finalize(a, ba)).rejects.toThrow(/attempt unavailable/i);
    await abandon(a, aa);
    await abandon(a, aa);
    await expect(finalize(a, aa)).rejects.toThrow(/terminal/i);
    await finalize(b, ba);
    await expect(abandon(b, ba)).rejects.toThrow(/terminal/i);
    await expect(finalize(b, aa)).rejects.toThrow(/attempt unavailable/i);
  });

  it("checks membership at finalize and blocks cross-shop and revoked actor", async () => {
    const id = requestId(),
      attempt = requestId();
    await reserve(id, null, USERS.staff);
    await begin(id, attempt, USERS.staff);
    await db.query(
      "update public.shop_memberships set is_active=false,revoked_at=now() where shop_id=$1 and user_id=$2",
      [shop, USERS.staff],
    );
    await expect(finalize(id, attempt)).rejects.toThrow(/active shop membership/i);
    expect((await db.query("select * from public.r2_product_photos")).rows).toEqual([]);
    await expect(begin(id, requestId(), USERS.staff)).rejects.toThrow(/unavailable/i);
  });

  it("rejects competing stale expected versions without enqueuing or altering current", async () => {
    const a = requestId(),
      b = requestId(),
      aa = requestId(),
      ba = requestId();
    await reserve(a);
    await reserve(b);
    await begin(a, aa);
    await begin(b, ba);
    await finalize(a, aa);
    await expect(finalize(b, ba)).rejects.toThrow(/photo changed/i);
    await expect(reserve(requestId())).rejects.toThrow(/photo changed/i);
    expect(
      (await db.query("select version,attempt_id from public.r2_product_photos")).rows,
    ).toEqual([{ version: a, attempt_id: aa }]);
    expect(await next(b)).toBeNull();
  });

  it("expires attempts and requests, preserves tombstones, and enforces cap", async () => {
    const id = requestId(),
      attempt = requestId();
    await reserve(id);
    await begin(id, attempt);
    await db.query(
      "update pos_private.r2_photo_attempts set created_at=clock_timestamp()-interval '16 minutes' where attempt_id=$1",
      [attempt],
    );
    await expect(finalize(id, attempt)).rejects.toThrow(/expired/i);
    await abandon(id, attempt);
    for (let n = 0; n < 9; n++) await begin(id, requestId());
    await expect(begin(id, requestId())).rejects.toThrow(/limit/i);
    await db.query(
      "update pos_private.r2_photo_requests set created_at=clock_timestamp()-interval '25 hours' where request_id=$1",
      [id],
    );
    await expect(reserve(id)).rejects.toThrow(/expired/i);
    await expect(begin(id, requestId())).rejects.toThrow(/unavailable/i);
    await expect(
      rpc(db, USERS.owner, "reserve_r2_photo", [shop, item, id, null, "b".repeat(64), 100]),
    ).rejects.toThrow(/conflict/i);
  });
  it("enforces per-shop pending and rolling reservation quotas", async () => {
    await db.query(
      `insert into pos_private.r2_photo_requests(request_id,shop_id,product_id,actor_id,digest,byte_size)
       select gen_random_uuid(),$1,$2,$3,$4,1 from generate_series(1,100)`,
      [shop, item, USERS.owner, digest],
    );
    await expect(reserve(requestId())).rejects.toThrow(/reservation limit/i);
    await db.query("update pos_private.r2_photo_requests set state='rejected'");
    await db.query(
      `insert into pos_private.r2_photo_requests(request_id,shop_id,product_id,actor_id,digest,byte_size,state)
       select gen_random_uuid(),$1,$2,$3,$4,1,'rejected' from generate_series(1,100)`,
      [shop, item, USERS.owner, digest],
    );
    await expect(reserve(requestId())).rejects.toThrow(/daily photo reservation limit/i);
  });

  it("rejects privileged attempts to link a different product or shop to a request", async () => {
    const id = requestId(),
      attempt = requestId();
    await reserve(id);
    await begin(id, attempt);
    const otherItem = (await product(db, shop)).id;
    const foreignItem = (await product(db, other, {}, USERS.other)).id;
    for (const [badShop, badProduct] of [
      [shop, otherItem],
      [other, foreignItem],
    ]) {
      await expect(
        db.query(
          "insert into public.r2_product_photos(shop_id,product_id,version,attempt_id) values($1,$2,$3,$4)",
          [badShop, badProduct, id, attempt],
        ),
      ).rejects.toThrow(/foreign key/i);
    }
    await finalize(id, attempt);
    await expect(
      db.query(
        "update public.r2_product_photos set product_id=$1 where shop_id=$2 and product_id=$3",
        [otherItem, shop, item],
      ),
    ).rejects.toThrow(/foreign key/i);
  });

  it("denies authenticated direct mutation of bindings, current references, and cleanup", async () => {
    const id = requestId(),
      attempt = requestId();
    await reserve(id);
    await begin(id, attempt);
    await finalize(id, attempt);
    for (const sql of [
      "update pos_private.r2_photo_requests set actor_id=gen_random_uuid()",
      "update pos_private.r2_photo_attempts set object_key='evil'",
      "delete from pos_private.r2_photo_cleanup",
      "update public.r2_product_photos set version=gen_random_uuid()",
      "delete from public.r2_product_photos",
    ])
      await expect(asUser(db, USERS.owner, sql)).rejects.toThrow(/permission denied/i);
    expect(
      (await db.query("select version,attempt_id from public.r2_product_photos")).rows,
    ).toEqual([{ version: id, attempt_id: attempt }]);
  });

  it("caps a single actor's pending requests without consuming another actor's quota", async () => {
    const ids = Array.from({ length: 5 }, requestId);
    for (const id of ids) await reserve(id);
    expect(await reserve(ids[0])).toEqual({ state: "pending" });
    await expect(reserve(requestId())).rejects.toThrow(/actor pending/i);
    expect(await reserve(requestId(), null, USERS.staff)).toEqual({ state: "pending" });
  });

  it("caps a single actor's daily requests even when requests are terminal", async () => {
    await db.query(
      `insert into pos_private.r2_photo_requests(request_id,shop_id,product_id,actor_id,digest,byte_size,state)
      select gen_random_uuid(),$1,$2,$3,$4,1,'rejected' from generate_series(1,20)`,
      [shop, item, USERS.owner, digest],
    );
    await expect(reserve(requestId())).rejects.toThrow(/actor daily photo reservation/i);
    expect(await reserve(requestId(), null, USERS.staff)).toEqual({ state: "pending" });
  });

  it("caps one actor's rolling attempts while another actor can register", async () => {
    const id = requestId();
    await reserve(id);
    await db.query(
      `insert into pos_private.r2_photo_requests(request_id,shop_id,product_id,actor_id,digest,byte_size,state)
      select gen_random_uuid(),$1,$2,$3,$4,1,'rejected' from generate_series(1,3)`,
      [shop, item, USERS.owner, digest],
    );
    await db.query(`insert into pos_private.r2_photo_attempts(attempt_id,request_id,object_key,state)
      select gen_random_uuid(),r.request_id,gen_random_uuid()::text,'abandoned' from pos_private.r2_photo_requests r
      cross join generate_series(1,10) where r.state='rejected'`);
    await expect(begin(id, requestId())).rejects.toThrow(/actor daily photo attempt/i);
    const staffId = requestId();
    await reserve(staffId, null, USERS.staff);
    expect(await begin(staffId, requestId(), USERS.staff)).toHaveProperty("key");
  });

  it("fails closed on absent configuration, null subjects and invalid arguments", async () => {
    const id = requestId(),
      attempt = requestId();
    await expect(
      rpc(db, null, "reserve_r2_photo", [shop, item, id, null, digest, 100]),
    ).rejects.toThrow();
    await expect(
      rpc(db, USERS.owner, "reserve_r2_photo", [shop, item, null, null, digest, 100]),
    ).rejects.toThrow(/invalid/i);
    await expect(
      rpc(db, USERS.owner, "reserve_r2_photo", [shop, item, id, null, null, 100]),
    ).rejects.toThrow(/invalid/i);
    await expect(
      rpc(db, USERS.owner, "reserve_r2_photo", [shop, item, id, null, digest, null]),
    ).rejects.toThrow(/invalid/i);
    await reserve(id);
    await expect(begin(id, null as unknown as string)).rejects.toThrow(/unavailable/i);
    await begin(id, attempt);
    await db.query("delete from pos_private.r2_photo_machine");
    await expect(finalize(id, attempt)).rejects.toThrow(/machine/i);
    await expect(next(id)).rejects.toThrow(/machine/i);
    await expect(
      rpc(db, null, "r2_photo_cleanup_for_request", [id, USERS.owner, shop]),
    ).rejects.toThrow(/machine/i);
  });

  it("rejects machine create_shop and rejects provisioning a user after create_shop", async () => {
    await expect(
      rpc(db, machine, "create_shop", ["Machine shop", "USD", "UTC", requestId()]),
    ).rejects.toThrow(/machine cannot be a shop member/i);
    expect(
      (
        await db.query<{ n: number }>(
          "select count(*)::int n from public.shop_memberships where user_id=$1",
          [machine],
        )
      ).rows[0].n,
    ).toBe(0);
    await rpc(db, USERS.outsider, "create_shop", ["Outsider shop", "USD", "UTC", requestId()]);
    await expect(
      db.query("update pos_private.r2_photo_machine set user_id=$1", [USERS.outsider]),
    ).rejects.toThrow(/machine cannot be a shop member/i);
    expect((await db.query("select user_id from pos_private.r2_photo_machine")).rows).toEqual([
      { user_id: machine },
    ]);
  });

  it("rejects nonexistent auth users before entering the advisory guard", async () => {
    const missing = requestId();
    await expect(
      db.query("update pos_private.r2_photo_machine set user_id=$1", [missing]),
    ).rejects.toThrow(/auth user unavailable/i);
    await expect(
      db.query("insert into public.shop_memberships(shop_id,user_id,role) values($1,$2,'staff')", [
        shop,
        missing,
      ]),
    ).rejects.toThrow(/auth user unavailable/i);
  });

  it("locks auth row before advisory on both trigger paths and rejects snapshot isolation", async () => {
    const def = (
      await db.query<{ def: string }>(
        "select pg_get_functiondef('pos_private.r2_machine_guard()'::regprocedure) def",
      )
    ).rows[0].def;
    expect(def.indexOf("from auth.users")).toBeGreaterThan(-1);
    expect(def.indexOf("from auth.users")).toBeLessThan(def.indexOf("pg_advisory_xact_lock"));
    expect(def).toMatch(/for update/i);
    for (const isolation of ["repeatable read", "serializable"]) {
      await expect(
        db.transaction(async (tx) => {
          await tx.exec(`set transaction isolation level ${isolation}`);
          await tx.query("update pos_private.r2_photo_machine set user_id=$1", [machine]);
        }),
      ).rejects.toThrow(/requires READ COMMITTED/i);
      await expect(
        db.transaction(async (tx) => {
          await tx.exec(`set transaction isolation level ${isolation}`);
          await tx.query(
            "insert into public.shop_memberships(shop_id,user_id,role) values($1,$2,'staff')",
            [shop, USERS.outsider],
          );
        }),
      ).rejects.toThrow(/requires READ COMMITTED/i);
    }
  });

  it("enforces rolling attempt quota across requests and rejects expired logical requests", async () => {
    await db.query("update pos_private.r2_photo_capacity set shop_limit=1000,bucket_limit=1000");
    const id = requestId();
    await reserve(id);
    await db.query(
      `insert into pos_private.r2_photo_requests(request_id,shop_id,product_id,actor_id,digest,byte_size)
       select gen_random_uuid(),$1,$2,$3,$4,1 from generate_series(1,20)`,
      [shop, item, USERS.owner, digest],
    );
    await db.query(
      `insert into pos_private.r2_photo_attempts(attempt_id,request_id,object_key,state)
       select gen_random_uuid(),r.request_id,gen_random_uuid()::text,'abandoned'
       from pos_private.r2_photo_requests r cross join generate_series(1,10)
       where r.request_id<>$1`,
      [id],
    );
    await expect(begin(id, requestId())).rejects.toThrow(/daily photo attempt limit/i);
    await db.query(
      "update pos_private.r2_photo_attempts set created_at=clock_timestamp()-interval '25 hours'",
    );
    const attempt = requestId();
    await begin(id, attempt);
    await db.query(
      "update pos_private.r2_photo_requests set created_at=clock_timestamp()-interval '25 hours' where request_id=$1",
      [id],
    );
    await expect(finalize(id, attempt)).rejects.toThrow(/expired/i);
  });
});
