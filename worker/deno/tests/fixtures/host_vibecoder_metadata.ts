/** Metadata cases shared by the CI gate and both host installer entry points. */
export const HOST_METADATA_CASES = [
  {
    name: "single quotes and comments",
    text:
      "[package] # package metadata\nname = 'vibecoder'\nversion = '2.0.0' # stable\n",
    valid: true,
  },
  {
    name: "double quotes",
    text: '[package]\nname = "vibecoder"\nversion = "2.0.0"\n',
    valid: true,
  },
  ...["02.0.0", "2.0.0-beta", "2.0", "2.0.0+build"].map((version) => ({
    name: `invalid version ${version}`,
    text: `[package]\nname = 'vibecoder'\nversion = '${version}'\n`,
    valid: false,
  })),
  {
    name: "wrong package",
    text: "[package]\nname = 'other'\nversion = '2.0.0'\n",
    valid: false,
  },
  {
    name: "duplicate version",
    text:
      "[package]\nname = 'vibecoder'\nversion = '2.0.0'\nversion = '2.0.0'\n",
    valid: false,
  },
  {
    name: "long malformed version",
    text: `[package]\nname = 'vibecoder'\nversion = '${
      "1".repeat(100_000)
    }.0.0!'\n`,
    valid: false,
  },
];
