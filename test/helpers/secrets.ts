/** Fake credentials of each format, put together at run time: no token-shaped literal sits in this file. */
export const FAKE = {
  aws: ["AKIA", "FAKE".repeat(4)].join(""),
  github: ["ghp", "_", "F".repeat(36)].join(""),
  githubPat: ["github", "_pat_", "F".repeat(60)].join(""),
  gitlab: ["glpat", "-", "F".repeat(20)].join(""),
  slack: ["xox", "b-", "1234567890-FAKEFAKE"].join(""),
  stripe: ["sk", "_live_", "F".repeat(24)].join(""),
  google: ["AI", "za", "F".repeat(35)].join(""),
  anthropic: ["sk-", "ant-", "F".repeat(40)].join(""),
  openai: ["sk-", "F".repeat(48)].join(""),
  npm: ["npm", "_", "F".repeat(36)].join(""),
  pypi: ["pypi-", "AgE", "F".repeat(60)].join(""),
  jwt: ["eyJ", "F".repeat(20), ".eyJ", "F".repeat(20), ".", "F".repeat(20)].join(""),
  key: ["-----BEGIN ", "OPENSSH PRIVATE KEY-----\nFAKEFAKEFAKE\n-----END OPENSSH PRIVATE KEY-----"].join(""),
  /** A key's first 4 lines, as `head -n 4` shows them: no END line. */
  keyHead: [["-----BEGIN ", "OPENSSH PRIVATE KEY-----"].join(""), ...["A", "B", "C"].map((c) => `FAKE${c}`.repeat(14))].join("\n"),
};
