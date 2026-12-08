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

// Required security properties after 0011 + local 0012. PGlite
// is single-session and does not prove lock behavior or real Auth/PostgREST.
describe("R2 direct-RPC authorization properties", () => {
  let db: PGlite;
  let shop: string;
  let item: string;
  beforeAll(async () => {
    db = await createDatabase({ coreOnly: true });
    await db.exec(
      await readFile(
        new URL("./fixtures/r2-sql/202610280011_r2_photo_foundation.sql", import.meta.url),
        "utf8",
      ),
    );
    await db.exec(
      await readFile(
        new URL("./fixtures/r2-sql/202610280012_r2_machine_gate.sql", import.meta.url),
        "utf8",
      ),
    );
  });
  beforeEach(async () => {
    ({ shopId: shop } = await fixture(db));
    item = (await product(db, shop)).id;
  });
  afterAll(async () => db.close());

  it("denies a member directly registering their chosen physical attempt", async () => {
    const request = requestId();
    await rpc(db, USERS.owner, "reserve_r2_photo", [
      shop,
      item,
      request,
      null,
      "a".repeat(64),
      100,
    ]);
    await expect(
      rpc(db, USERS.owner, "begin_r2_photo_attempt", [request, requestId()]),
    ).rejects.toMatchObject({ code: "42501" });
  });
  it("denies a member direct access to physical attempt metadata", async () => {
    await expect(
      asUser(db, USERS.owner, "select attempt_id from public.r2_product_photos"),
    ).rejects.toMatchObject({ code: "42501" });
  });
});
