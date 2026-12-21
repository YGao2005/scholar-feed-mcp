import { test } from "node:test";
import assert from "node:assert/strict";
import { errorCode } from "../client.js";

test("logs a short machine code and nothing else from an error body", () => {
  assert.equal(
    errorCode('{"code":"pro_required","detail":"2401.00001 needs Pro"}'),
    "pro_required",
  );
  assert.equal(
    errorCode('{"error":"quota_exceeded","message":"x"}'),
    "quota_exceeded",
  );
  assert.equal(errorCode('{"error":"paper 2401.00001 not found"}'), "-");
  assert.equal(errorCode("<html>session abc123</html>"), "-");
  assert.equal(errorCode("null"), "-");
});
