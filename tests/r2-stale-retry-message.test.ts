import { describe, expect, it } from "vitest";
import { photoSavedMessage } from "../src/components/product-photo";

describe("idempotent photo retry feedback", () => {
  it("says the earlier photo was saved without representing it as current", () => {
    expect(photoSavedMessage({ current: "newer", cleanup: "accepted" }, "older")).toBe(
      "Earlier photo saved; a newer photo is current.",
    );
    expect(photoSavedMessage({ current: "newer", cleanup: "pending" }, "older")).toBe(
      "Earlier photo saved; a newer photo is current. Previous photo cleanup pending.",
    );
  });
  it("distinguishes a current upload and its pending cleanup", () => {
    expect(photoSavedMessage({ current: "same", cleanup: "none" }, "same")).toBe("Photo saved.");
    expect(photoSavedMessage({ current: "same", cleanup: "pending" }, "same")).toBe(
      "Photo saved; previous photo cleanup pending.",
    );
  });
});
