import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  abandonedTags,
  jarRevision,
  pinIsCurrent,
  recordedSha256,
  releaseTag,
  releaseUrl,
  tagOfBranch,
  upgradeBranch,
  withPin,
} from "../scripts/tlc-upgrade";

const COMMIT = "52a6ba2d8259ab43c365cc525d4f36e4da2986c9";
const SHA = "660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8";
const OTHER_SHA =
  "9b36e67cd0e1200c7c9cb7cb33ee3b23ace9df55d15e90a9a939f04a5a771ea1";
const REPO = "genged/capshelf";

describe("tlc upgrade", () => {
  test("names the release and the branch from the TLC commit", () => {
    expect(releaseTag("1.8.0", COMMIT)).toBe("tlc-1.8.0-52a6ba2");
    expect(upgradeBranch("1.8.0", COMMIT)).toBe(
      "tlc-upgrade/tlc-1.8.0-52a6ba2",
    );
    expect(tagOfBranch(upgradeBranch("1.8.0", COMMIT))).toBe(
      "tlc-1.8.0-52a6ba2",
    );
    expect(releaseUrl(REPO, "tlc-1.8.0-52a6ba2")).toBe(
      "https://github.com/genged/capshelf/releases/download/tlc-1.8.0-52a6ba2/tla2tools.jar",
    );
  });

  test("ignores branches that the job did not make", () => {
    expect(tagOfBranch("claude/owned-proposals")).toBeNull();
    expect(tagOfBranch("tlc-upgrade/v0.16.0")).toBeNull();
    expect(tagOfBranch("tlc-upgrade/tlc-1.8.0-52a6ba2-extra")).toBeNull();
  });

  test("reads the TLC commit from the jar manifest", () => {
    const manifest = [
      "Manifest-Version: 1.0",
      "X-Git-Branch: master",
      `X-Git-Revision: ${COMMIT}\r`,
      "X-Git-ShortRevision: 52a6ba2",
    ].join("\n");
    expect(jarRevision(manifest)).toBe(COMMIT);
    expect(jarRevision("X-Git-Revision: unknown")).toBeNull();
  });

  test("accepts only a SHA-256 digest that GitHub recorded", () => {
    expect(recordedSha256(`sha256:${SHA}`)).toBe(SHA);
    expect(recordedSha256(null)).toBeNull();
    expect(recordedSha256(`sha512:${SHA}`)).toBeNull();
  });

  test("a pin is current only for the same jar through a copy in this repository", () => {
    const copy = {
      version: "1.8.0",
      commit: COMMIT,
      url: releaseUrl(REPO, "tlc-1.8.0-52a6ba2"),
      sha256: SHA,
    };
    expect(pinIsCurrent(copy, SHA, REPO)).toBe(true);
    expect(pinIsCurrent(copy, OTHER_SHA, REPO)).toBe(false);
    // The pin from before the job names the jar on the TLC release itself.
    expect(pinIsCurrent({ version: "1.8.0", sha256: SHA }, SHA, REPO)).toBe(
      false,
    );
    expect(
      pinIsCurrent(
        {
          ...copy,
          url: "https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar",
        },
        SHA,
        REPO,
      ),
    ).toBe(false);
  });

  test("the new pin changes only the tlc object of tla/models.json", () => {
    const models = readFileSync(
      join(import.meta.dir, "..", "tla", "models.json"),
      "utf-8",
    );
    const pin = {
      version: "1.8.0",
      commit: "0123456789abcdef0123456789abcdef01234567",
      url: releaseUrl(REPO, "tlc-1.8.0-0123456"),
      sha256: OTHER_SHA,
    };
    const next = withPin(models, pin);
    expect(JSON.parse(next).tlc).toEqual(pin);
    expect(JSON.parse(next).models).toEqual(JSON.parse(models).models);
    const tail = (text: string) => text.slice(text.indexOf('  "models"'));
    expect(tail(next)).toBe(tail(models));
    expect(withPin(next, pin)).toBe(next);
  });

  test("deletes only the copies of pull requests closed without a merge", () => {
    const pulls = [
      {
        number: 1,
        headRefName: "tlc-upgrade/tlc-1.8.0-aaaaaaa",
        state: "MERGED",
      },
      {
        number: 2,
        headRefName: "tlc-upgrade/tlc-1.8.0-bbbbbbb",
        state: "CLOSED",
      },
      {
        number: 3,
        headRefName: "tlc-upgrade/tlc-1.8.0-ccccccc",
        state: "CLOSED",
      },
      {
        number: 4,
        headRefName: "tlc-upgrade/tlc-1.8.0-ddddddd",
        state: "OPEN",
      },
      { number: 5, headRefName: "claude/owned-proposals", state: "CLOSED" },
    ];
    // ccccccc is the pin: someone pinned that build by hand after closing #3.
    expect(abandonedTags(pulls, "tlc-1.8.0-ccccccc")).toEqual([
      "tlc-1.8.0-bbbbbbb",
    ]);
    expect(abandonedTags(pulls, null)).toEqual([
      "tlc-1.8.0-bbbbbbb",
      "tlc-1.8.0-ccccccc",
    ]);
  });
});
