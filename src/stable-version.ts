/** Throws for anything but `major.minor.patch`. */
export function compareStableVersions(left: string, right: string): number {
  const a = parseStableVersion(left);
  const b = parseStableVersion(right);
  for (let i = 0; i < a.length; i += 1) {
    const delta = a[i]! - b[i]!;
    if (delta !== 0) return delta;
  }
  return 0;
}

function parseStableVersion(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match)
    throw new Error(`expected stable semantic version, got ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}
