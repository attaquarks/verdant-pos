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

// Regression cases from auditor5400; PGlite is one session, not a lock-scheduling proof.
describe("R2 protocol completion regression", () => {
  let db: PGlite;
  let shop: string;
  let other: string;
  let first: string;
  let second: string;
  const machine = "20000000-0000-4000-8000-000000000001";
  const digest = "a".repeat(64);
  const reserve = (item: string, id: string, expected: string | null = null) =>
    rpc(db, USERS.owner, "reserve_r2_photo", [shop, item, id, expected, digest, 100]);
  const begin = (id: string, attempt: string) =>
    rpc(db, USERS.owner, "begin_r2_photo_attempt", [id, attempt]);
  const finalize = (id: string, attempt: string) =>
    rpc(db, machine, "finalize_r2_photo", [id, attempt]);
  const status = (id: string, user: string = USERS.owner) =>
    rpc(db, user, "r2_photo_cleanup_status", [id]);
  const target = (id: string, actor = USERS.owner, s = shop, user = machine) =>
    rpc(db, user, "r2_photo_cleanup_for_request", [id, actor, s]);
  const ack = (attempt: string) => rpc(db, machine, "accept_r2_photo_cleanup", [attempt]);
  const commit = async (
    item: string,
    id: string,
    attempt: string,
    expected: string | null = null,
  ) => {
    await reserve(item, id, expected);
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
    first = (await product(db, shop)).id;
    second = (await product(db, shop)).id;
    await db.query("insert into auth.users(id) values ($1)", [machine]);
    await db.query("insert into pos_private.r2_photo_machine(user_id) values ($1)", [machine]);
  });
  afterAll(async () => db.close());

  it("fences older attempts and never reissues a physical key", async () => {
    const id = requestId(),
      older = requestId(),
      newer = requestId();
    await reserve(first, id);
    await begin(id, older);
    await begin(id, newer);
    await expect(finalize(id, older)).rejects.toThrow(/terminal/i);
    await expect(begin(id, older)).rejects.toThrow(); // failed insert rolls back supersession
    expect(await finalize(id, newer)).toEqual({ product: first, version: id });
    expect(
      (
        await db.query("select attempt_id from public.r2_product_photos where product_id=$1", [
          first,
        ])
      ).rows,
    ).toEqual([{ attempt_id: newer }]);
    await expect(finalize(id, older)).rejects.toThrow(/conflict/i);
    expect(
      (
        await db.query("select state from pos_private.r2_photo_attempts where attempt_id=$1", [
          older,
        ])
      ).rows,
    ).toEqual([{ state: "abandoned" }]);
  });

  it("simulates the opposite finalize-before-new-begin ordering", async () => {
    const id = requestId(),
      older = requestId(),
      newer = requestId();
    await reserve(first, id);
    await begin(id, older);
    expect(await finalize(id, older)).toEqual({ product: first, version: id });
    await expect(begin(id, newer)).rejects.toThrow(/unavailable/i);
    expect(
      (
        await db.query("select attempt_id from public.r2_product_photos where product_id=$1", [
          first,
        ])
      ).rows,
    ).toEqual([{ attempt_id: older }]);
    expect(
      (
        await db.query(
          "select count(*)::int as n from pos_private.r2_photo_attempts where attempt_id=$1",
          [newer],
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
  });

  it("finds request-specific predecessor even when a different cleanup is older", async () => {
    const [a, b, x, y, aa, ba, xa, ya] = Array.from({ length: 8 }, requestId);
    await commit(first, x, xa);
    await commit(first, y, ya, x);
    await commit(second, a, aa);
    expect(await commit(second, b, ba, a)).toEqual({ product: second, version: b });
    expect(await reserve(second, b, a)).toEqual({
      state: "committed",
      product: second,
      version: b,
    });
    expect(await target(b)).toEqual({ attempt: aa, key: `${shop}/${second}/${aa}` });
    expect(await target(y)).toEqual({ attempt: xa, key: `${shop}/${first}/${xa}` });
    expect(await status(b)).toEqual({ state: "pending", product: second, version: b });
    await expect(status(b, USERS.staff)).rejects.toThrow(/unavailable/i);
    await expect(status(b, USERS.other)).rejects.toThrow(/unavailable/i);
    await expect(status(requestId(), USERS.other)).rejects.toThrow(/unavailable/i);
    expect(await target(b, USERS.owner, other)).toBeNull();
    await expect(target(b, USERS.owner, shop, USERS.owner)).rejects.toThrow(/machine/i);
    await expect(ack(ba)).rejects.toThrow(/unavailable/i);
  });

  it("keeps distinct A→B→C receipts and handles lost delete/ack retries", async () => {
    const [a, b, c, aa, ba, ca] = Array.from({ length: 6 }, requestId);
    await commit(first, a, aa);
    await commit(first, b, ba, a);
    await commit(first, c, ca, b);
    expect(await status(a)).toEqual({ state: "none", product: first, version: a });
    expect(await target(b)).toEqual({ attempt: aa, key: `${shop}/${first}/${aa}` });
    expect(await target(c)).toEqual({ attempt: ba, key: `${shop}/${first}/${ba}` });
    // A failed/lost DELETE is not acknowledged and remains selectable.
    expect(await target(b)).toEqual({ attempt: aa, key: `${shop}/${first}/${aa}` });
    expect(await ack(aa)).toEqual({ state: "accepted" });
    expect(await ack(aa)).toEqual({ state: "accepted" }); // lost ack response
    expect(await target(b)).toBeNull();
    expect(await status(b)).toEqual({ state: "accepted", product: first, version: b });
    expect(await finalize(a, aa)).toEqual({ product: first, version: a });
    expect(await reserve(first, a)).toEqual({ state: "committed", product: first, version: a });
    expect(
      (await db.query("select version from public.r2_product_photos where product_id=$1", [first]))
        .rows,
    ).toEqual([{ version: c }]);
  });

  it("counts committed, retired, unknown and old attempts until definitively cleared", async () => {
    await db.query("update pos_private.r2_photo_capacity set shop_limit=3,bucket_limit=4");
    const [a, b, aa, ba, unknown] = Array.from({ length: 5 }, requestId);
    await commit(first, a, aa);
    await commit(first, b, ba, a); // 2 occupied incl retired
    await reserve(second, requestId()); // does not occupy a key
    const u = requestId();
    await reserve(second, u);
    await begin(u, unknown);
    await rpc(db, machine, "abandon_r2_photo_attempt", [u, unknown]);
    await db.query(
      "update pos_private.r2_photo_attempts set created_at=clock_timestamp()-interval '90 days' where attempt_id=$1",
      [unknown],
    );
    await expect(begin(u, requestId())).rejects.toThrow(/shop capacity/i);
    await expect(
      asUser(db, USERS.owner, "select pos_private.reconcile_r2_photo_absent($1,$2)", [
        unknown,
        "verified no in flight and absent",
      ]),
    ).rejects.toThrow(/permission denied/i);
    await ack(aa); // confirmed retired predecessor absent
    const next = requestId();
    await begin(u, next);
    await expect(begin(u, requestId())).rejects.toThrow(/shop capacity/i);
    await db.query("select pos_private.reconcile_r2_photo_absent($1,$2)", [
      unknown,
      "operator verified no in flight and absent",
    ]);
    await begin(u, requestId());
  });

  it("enforces global capacity across shops and rejects snapshot isolation", async () => {
    await db.query("update pos_private.r2_photo_capacity set shop_limit=10,bucket_limit=1");
    const id = requestId(),
      attempt = requestId();
    await commit(first, id, attempt);
    const otherProduct = (await product(db, other, {}, USERS.other)).id,
      id2 = requestId();
    await rpc(db, USERS.other, "reserve_r2_photo", [other, otherProduct, id2, null, digest, 100]);
    await expect(
      rpc(db, USERS.other, "begin_r2_photo_attempt", [id2, requestId()]),
    ).rejects.toThrow(/bucket capacity/i);
    await expect(
      db.transaction(async (tx) => {
        await tx.exec("set transaction isolation level repeatable read");
        await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [USERS.other]);
        await tx.exec("set local role authenticated");
        return tx.query("select public.begin_r2_photo_attempt($1,$2)", [id2, requestId()]);
      }),
    ).rejects.toThrow(/READ COMMITTED/i);
  });
});
