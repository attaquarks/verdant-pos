import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { USERS, createDatabase, fixture, product, requestId, rpc } from "./helpers/database";

describe("no-PUT registration tombstone, simulated transaction order", () => {
  let db: PGlite, shop: string, item: string;
  const machine = "20000000-0000-4000-8000-000000000001";
  const digest = "a".repeat(64);
  beforeAll(async () => {
    db = await createDatabase({ coreOnly: true });
    for (const n of [
      "202610280011_r2_photo_foundation.sql",
      "202610280012_r2_machine_gate.sql",
      "202610280013_r2_registration_fence.sql",
    ])
      await db.exec(await readFile(new URL(`./fixtures/r2-sql/${n}`, import.meta.url), "utf8"));
  });
  beforeEach(async () => {
    ({ shopId: shop } = await fixture(db));
    item = (await product(db, shop)).id;
    await db.query("insert into auth.users(id) values($1)", [machine]);
    await db.query("insert into pos_private.r2_photo_machine(user_id) values($1)", [machine]);
  });
  afterAll(async () => db.close());
  const setup = async () => {
    const r = requestId(),
      a = requestId();
    await rpc(db, USERS.owner, "reserve_r2_photo", [shop, item, r, null, digest, 100]);
    return { r, a, args: [r, a, USERS.owner, shop, item, null, digest, 100] };
  };
  it("fence first blocks a late begin, including after idempotent repeated fence", async () => {
    const { a, args } = await setup();
    expect(await rpc(db, machine, "fence_r2_photo_registration", args)).toMatchObject({
      state: "fenced",
      attempt: a,
    });
    expect(await rpc(db, machine, "fence_r2_photo_registration", args)).toMatchObject({
      state: "fenced",
      attempt: a,
    });
    await expect(rpc(db, machine, "begin_r2_photo_attempt", args)).rejects.toMatchObject({
      code: "23505",
    });
    expect(
      (await db.query("select * from pos_private.r2_photo_attempts where attempt_id=$1", [a])).rows,
    ).toHaveLength(0);
  });
  it("begin first is abandoned and can never be issued again", async () => {
    const { a, args } = await setup();
    await rpc(db, machine, "begin_r2_photo_attempt", args);
    await rpc(db, machine, "fence_r2_photo_registration", args);
    expect(
      (await db.query("select state from pos_private.r2_photo_attempts where attempt_id=$1", [a]))
        .rows[0],
    ).toEqual({ state: "abandoned" });
    await expect(rpc(db, machine, "begin_r2_photo_attempt", args)).rejects.toMatchObject({
      code: "23505",
    });
  });
  it("releases capacity only for the durable no-PUT tombstone, not ordinary abandoned uploads", async () => {
    await db.query("update pos_private.r2_photo_capacity set bucket_limit=1, shop_limit=1");
    const { r, a, args } = await setup();
    await rpc(db, machine, "begin_r2_photo_attempt", args);
    await rpc(db, machine, "abandon_r2_photo_attempt", [r, a]);
    const next = requestId(),
      nextArgs = [r, next, USERS.owner, shop, item, null, digest, 100];
    await expect(rpc(db, machine, "begin_r2_photo_attempt", nextArgs)).rejects.toMatchObject({
      code: "23514",
    });
    // In this synthetic case the machine has independent no-PUT proof.
    await rpc(db, machine, "fence_r2_photo_registration", args);
    await expect(rpc(db, machine, "begin_r2_photo_attempt", nextArgs)).resolves.toMatchObject({
      attempt: next,
    });
    await db.query("update pos_private.r2_photo_capacity set bucket_limit=400, shop_limit=150");
  });
  it("permits fencing the recorded binding after membership revocation", async () => {
    const { a, args } = await setup();
    await rpc(db, machine, "begin_r2_photo_attempt", args);
    await db.query(
      "update public.shop_memberships set is_active=false, revoked_at=clock_timestamp() where shop_id=$1 and user_id=$2",
      [shop, USERS.owner],
    );
    expect(await rpc(db, machine, "fence_r2_photo_registration", args)).toMatchObject({
      state: "fenced",
      attempt: a,
    });
  });
  it("rejects non-machine and wrong binding, never fences current committed attempt", async () => {
    const { r, a, args } = await setup();
    await expect(rpc(db, USERS.owner, "fence_r2_photo_registration", args)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      rpc(db, machine, "fence_r2_photo_registration", [
        r,
        a,
        USERS.other,
        shop,
        item,
        null,
        digest,
        100,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await rpc(db, machine, "begin_r2_photo_attempt", args);
    await rpc(db, machine, "finalize_r2_photo", [r, a]);
    await expect(rpc(db, machine, "fence_r2_photo_registration", args)).rejects.toMatchObject({
      code: "23505",
    });
    expect(
      (await db.query("select state from pos_private.r2_photo_attempts where attempt_id=$1", [a]))
        .rows[0],
    ).toEqual({ state: "committed" });
    expect(
      (
        await db.query(
          "select * from pos_private.r2_photo_registration_fences where attempt_id=$1",
          [a],
        )
      ).rows,
    ).toHaveLength(0);
  });
});
