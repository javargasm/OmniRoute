import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseAstraVideoPolicy, resolveAstraVideoGrant } from "../../src/lib/astraVideo/grants.ts";
import fixtures from "../fixtures/astra-policy-v1.json" with { type: "json" };

const { policy } = fixtures;
const [binding] = policy.bindings;
const cases: { raw: string; valid: boolean; allowed: boolean }[] = [];
function add(value: unknown, valid = false, allowed = false) {
  cases.push({ raw: JSON.stringify(value), valid, allowed });
}
function row(change: object, valid = false, allowed = false) {
  add({ ...policy, bindings: [{ ...binding, ...change }] }, valid, allowed);
}
add(policy, true, true);
add({ ...policy, schemaVersion: undefined }, true, true);
add({ ...policy, revision: Number.MAX_SAFE_INTEGER }, true, true);
add({ ...policy, bindings: [] }, true);
row({ active: false }, true);
row({ visual: false }, true);
row({ audio: true }, true, true);
add({ ...policy, bindings: [binding, { ...binding, workspaceId: "other" }] });
for (const change of fixtures.invalidPolicies) add({ ...policy, ...change });
for (const change of fixtures.invalidBindings) row(change);
for (const name of ["revision", "bindings"]) add({ ...policy, [name]: undefined });
for (const name of Object.keys(binding)) row({ [name]: undefined });
for (const field of ["keyId", "workspaceId", "principalId", "connectionIds"]) {
  const change = (id: unknown) => ({ [field]: field === "connectionIds" ? [id] : id });
  for (const id of fixtures.invalidIds) row(change(id));
  for (const [length, valid] of fixtures.lengths) {
    for (const char of ["x", "🚀"])
      row(change(char.repeat(Number(length))), Boolean(valid), Boolean(valid));
  }
}
for (const raw of fixtures.invalidJson) cases.push({ raw, valid: false, allowed: false });

test("Astra policy v1: gateway validation and grants", () => {
  for (const { raw, valid, allowed } of cases) {
    if (!valid) {
      assert.throws(() => parseAstraVideoPolicy(raw), raw);
      continue;
    }
    const parsed = parseAstraVideoPolicy(raw);
    assert.equal(
      Boolean(resolveAstraVideoGrant(parsed, parsed.bindings[0]?.keyId ?? "k")),
      allowed,
      raw
    );
  }
});

test(
  "Astra policy v1: worker validates the same bytes and permissions",
  { skip: process.platform === "win32" },
  (t) => {
    const result = spawnSync(
      "python3",
      ["-I", "-B", fileURLToPath(new URL("./astra_policy_contract.py", import.meta.url))],
      {
        input: JSON.stringify(cases),
        encoding: "utf8",
      }
    );
    if (
      (result.error && "code" in result.error && result.error.code === "ENOENT") ||
      result.status === 77
    )
      return t.skip("Python 3.10+ required");
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
);
