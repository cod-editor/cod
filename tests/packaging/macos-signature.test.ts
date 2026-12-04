import assert from "node:assert/strict";
import { test } from "node:test";
import { stableDeveloperIdSignature } from "../../scripts/macos-signature.mjs";

const stable = `Executable=/Applications/Cod.app/Contents/MacOS/Cod
Identifier=dev.cod.desktop
CodeDirectory v=20500 size=520 flags=0x10000(runtime) hashes=10+7 location=embedded
Authority=Developer ID Application: Example Developer (A1B2C3D4E5)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
TeamIdentifier=A1B2C3D4E5
designated => anchor apple generic and identifier "dev.cod.desktop" and certificate leaf[subject.OU] = A1B2C3D4E5`;

test("accept a hardened stable Developer ID designated requirement", () => {
  assert.equal(stableDeveloperIdSignature(stable), true);
});

test("reject per-build, unhardened and incomplete signing identities", () => {
  const adHoc = `flags=0x2(adhoc)\nTeamIdentifier=not set\ndesignated => cdhash H"abc"`;
  assert.equal(stableDeveloperIdSignature(adHoc), false);
  assert.equal(
    stableDeveloperIdSignature(stable.replace("(runtime)", "(none)")),
    false,
  );
  assert.equal(
    stableDeveloperIdSignature(stable.replace(/TeamIdentifier=.*/, "")),
    false,
  );
  assert.equal(
    stableDeveloperIdSignature(
      stable.replace(
        /designated =>.*/,
        'designated => cdhash H"build-specific"',
      ),
    ),
    false,
  );
});
