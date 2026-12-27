export type ManagedToolName =
  "pnpm" | "gitleaks" | "actionlint" | "zizmor" | "shellcheck" | "shfmt" | "lychee";
export type HostTarget = "linux-x64" | "linux-arm64" | "darwin-arm64" | "darwin-x64";

export type ReleaseSpec = {
  readonly url: string;
  readonly sha256: string;
  readonly binarySha256: string;
};
export type ManagedToolSpec = {
  readonly name: ManagedToolName;
  readonly binaryName: string;
  readonly version: string;
  readonly archiveFormat?: "tar.gz" | "raw";
  readonly versionArgs: readonly string[];
  readonly matchVersion: (output: string, expectedVersion: string) => boolean;
  readonly releases: Readonly<Record<HostTarget, ReleaseSpec>>;
};

const GH = "https://github.com";
const rel = (path: string, sha256: string, binarySha256: string): ReleaseSpec => ({
  url: `${GH}/${path}`,
  sha256,
  binarySha256,
});
const esc = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const MANAGED_TOOLS: Readonly<Record<ManagedToolName, ManagedToolSpec>> = {
  pnpm: {
    name: "pnpm",
    binaryName: "pnpm",
    version: "12.25.1",
    versionArgs: ["--version"],
    matchVersion: (out, v) => out.trim() === v,
    releases: {
      "linux-x64": rel(
        "pnpm/pnpm/releases/download/v12.25.1/pnpm-linux-x64.tar.gz",
        "390495e98adbed7ff00d8c2828d68ee39ad0b5bd95490e1e1be745e5fdbb7723",
        "86ac4eee4451ce058bb6406d39223ac12733abe3e615780485d330786e207591",
      ),
      "linux-arm64": rel(
        "pnpm/pnpm/releases/download/v12.25.1/pnpm-linux-arm64.tar.gz",
        "808a65b1794fd9da3f573e250694fd643c5c756c3c4dd54df36dafb165c710a3",
        "16369ed7f32cd72b4154d4ea427f78ffb5f8e54c045486928dcecc1ff579fb89",
      ),
      "darwin-arm64": rel(
        "pnpm/pnpm/releases/download/v12.25.1/pnpm-darwin-arm64.tar.gz",
        "4085aac529c6583d0e6805079a4826faec4f1dbf7c6b5bceb178badf7b58d489",
        "e9336f0b00388f9d8171eedd71d0d333deb64f883c224f3d28efc45bf88dd9bc",
      ),
      "darwin-x64": rel(
        "pnpm/pnpm/releases/download/v12.25.1/pnpm-darwin-x64.tar.gz",
        "368bb745c246dd31c34b4173217f751a4b4f23aa1df5fbd8b8411e3fdf648c17",
        "726aceedf804a7ee037e9a6550839960b3372f6ffea02f46f190df1d3a78c4d9",
      ),
    },
  },
  gitleaks: {
    name: "gitleaks",
    binaryName: "gitleaks",
    version: "8.30.1",
    versionArgs: ["version"],
    matchVersion: (out, v) => out.trim() === v,
    releases: {
      "linux-x64": rel(
        "gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz",
        "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
        "88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509",
      ),
      "linux-arm64": rel(
        "gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_arm64.tar.gz",
        "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
        "00e91bbe655bd7c47753e8cfe61cb76ea1a5d7e7702fe161ee40102b46b3823b",
      ),
      "darwin-arm64": rel(
        "gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_darwin_arm64.tar.gz",
        "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
        "ba52fb1bfabbcde42f032afad3d6e0b19dff8ed105229a16e7caa338bbc0e84f",
      ),
      "darwin-x64": rel(
        "gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_darwin_x64.tar.gz",
        "dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709",
        "cee01fea7173f1b779dff188e1c26ecbcb4027d394acc573b23aaf0be260e291",
      ),
    },
  },
  actionlint: {
    name: "actionlint",
    binaryName: "actionlint",
    version: "1.7.12",
    versionArgs: ["--version"],
    matchVersion: (out, v) => new RegExp(`(^|[^0-9.])v?${esc(v)}([^0-9.]|$)`, "m").test(out.trim()),
    releases: {
      "linux-x64": rel(
        "rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz",
        "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
        "c872d6db8c6bf83a8eaa704fc93999f027d55dffbc63b8a6abdccb47df5f4cd4",
      ),
      "linux-arm64": rel(
        "rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_arm64.tar.gz",
        "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
        "ac0323433c2853ec3fb978c611430c5b3dc5d43c58d1a1ec031b00ab572beb60",
      ),
      "darwin-arm64": rel(
        "rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_darwin_arm64.tar.gz",
        "aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f",
        "8db11704dc296f096216db4db65d86cd7f0ebfdf4c38453a1da276b137b88388",
      ),
      "darwin-x64": rel(
        "rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_darwin_amd64.tar.gz",
        "5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644",
        "d1f7cee75ae2873609bd9567b4600bebc5315a5e733e73202987a44fafdd53b2",
      ),
    },
  },
  zizmor: {
    name: "zizmor",
    binaryName: "zizmor",
    version: "1.33.1",
    versionArgs: ["--version"],
    matchVersion: (out, v) => new RegExp(`^zizmor\\s+v?${esc(v)}$`, "m").test(out.trim()),
    releases: {
      "linux-x64": rel(
        "zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-unknown-linux-gnu.tar.gz",
        "3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43",
        "14970ef52920b926a53cd858ca98dced1c85c5b06415cc8a9298a641a41cb772",
      ),
      "linux-arm64": rel(
        "zizmorcore/zizmor/releases/download/v1.33.1/zizmor-aarch64-unknown-linux-gnu.tar.gz",
        "aa487c792a7cbbe86e4f8dccd3b66de33b3b51813c090aaa0842d7ea08a3fc35",
        "9e28bef1be594d183839b699524fbc77ecf7fc743dbcccd7f98d0b7a33b2674f",
      ),
      "darwin-arm64": rel(
        "zizmorcore/zizmor/releases/download/v1.33.1/zizmor-aarch64-apple-darwin.tar.gz",
        "68516d45723aac36e9c87c47d56e8418009fcb919c6ceb44514d85b9d0c1c011",
        "04a7c30003b740ec295fe81cbd1b2f0c6fa02839f10fa715ad64c70e930ae471",
      ),
      "darwin-x64": rel(
        "zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-apple-darwin.tar.gz",
        "8b609d38243c6dd6ddd29bf93d02d886eb507383fe4735b1cde73e66e4de4f29",
        "0f44d0338b15a8052ab231492189c5590fa60adc1e0af0e877c3fcaabd3567df",
      ),
    },
  },
  shellcheck: {
    name: "shellcheck",
    binaryName: "shellcheck",
    version: "0.12.0",
    versionArgs: ["--version"],
    matchVersion: (out, v) => new RegExp(`^version:\\s+v?${esc(v)}$`, "m").test(out.trim()),
    releases: {
      "linux-x64": rel(
        "koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.x86_64.tar.gz",
        "11b3672390576d2dc9d7172d52d51a90f917100b07e0f840a1a96bcc6bc9294e",
        "2e1c33d3178d2638978618a20bdb9d0dc099899d2570d91a6f5cc37224aece46",
      ),
      "linux-arm64": rel(
        "koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.aarch64.tar.gz",
        "67c620344c90f87fe229844d537bc45499c9e6bb93efeb136d0ccf05b6f51aed",
        "f918f8d475b2442ad93bf4f61c57fd31d115996321ec723cb8c2264a4e3c1327",
      ),
      "darwin-arm64": rel(
        "koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.darwin.aarch64.tar.gz",
        "c014f7e5f766d68c9ce6f2cd322f8c2b7e531dc7ad7f008b30ec76b6d606a307",
        "ef0bab89fa35e41211ebbca73777ccfec91031cd117dab0b3749d0bef922d034",
      ),
      "darwin-x64": rel(
        "koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.darwin.x86_64.tar.gz",
        "5d7d970bb3b1f4bbc085bb832931732628969873df9e13678cd0204ab540fc65",
        "9db3d4aed426b000700145de91045c77ec277696074f83a7489709c8397d0c4b",
      ),
    },
  },
  shfmt: {
    name: "shfmt",
    binaryName: "shfmt",
    version: "3.15.0",
    archiveFormat: "raw",
    versionArgs: ["--version"],
    matchVersion: (output, expectedVersion) =>
      new RegExp(`^v${esc(expectedVersion)}$`).test(output.trim()),
    releases: {
      "linux-x64": rel(
        "mvdan/sh/releases/download/v3.15.0/shfmt_v3.15.0_linux_amd64",
        "f2492d84c0608cccadabf7b1f94f0b669352f17c5d19ecac5f1418b6835f5e41",
        "f2492d84c0608cccadabf7b1f94f0b669352f17c5d19ecac5f1418b6835f5e41",
      ),
      "linux-arm64": rel(
        "mvdan/sh/releases/download/v3.15.0/shfmt_v3.15.0_linux_arm64",
        "80d76b688845a088c186a33842ab92678de473535e8c4a52a8777d0c69bd435a",
        "80d76b688845a088c186a33842ab92678de473535e8c4a52a8777d0c69bd435a",
      ),
      "darwin-arm64": rel(
        "mvdan/sh/releases/download/v3.15.0/shfmt_v3.15.0_darwin_arm64",
        "f47c095e05b61181986ae2043ff5025b6b7232ac194a75f519ab3f8e364653a9",
        "f47c095e05b61181986ae2043ff5025b6b7232ac194a75f519ab3f8e364653a9",
      ),
      "darwin-x64": rel(
        "mvdan/sh/releases/download/v3.15.0/shfmt_v3.15.0_darwin_amd64",
        "443074cbeda9421d3733e33f2600f918f92a0e3386dfd012379a7c933f06e89d",
        "443074cbeda9421d3733e33f2600f918f92a0e3386dfd012379a7c933f06e89d",
      ),
    },
  },
  lychee: {
    name: "lychee",
    binaryName: "lychee",
    version: "0.24.2",
    versionArgs: ["--version"],
    matchVersion: (out, v) => out.trim() === `lychee ${v}`,
    releases: {
      "linux-x64": rel(
        "lycheeverse/lychee/releases/download/lychee-v0.24.2/lychee-x86_64-unknown-linux-gnu.tar.gz",
        "1f4e0ef7f6554a6ed33dd7ac144fb2e1bbed98598e7af973042fc5cd43951c9a",
        "87e6e75195df5753f08c53b5c0a13694b8328edd8df009914ae9e29b5000162d",
      ),
      "linux-arm64": rel(
        "lycheeverse/lychee/releases/download/lychee-v0.24.2/lychee-aarch64-unknown-linux-gnu.tar.gz",
        "91a7bd65685da41b90ccb9bc867a3d649a7818042dae04ff405e55a25bddee4c",
        "7674d743f60997b0f2c6d6dbf4e02b50b311d8fe6c0051b11ad085c3f244e98a",
      ),
      "darwin-arm64": rel(
        "lycheeverse/lychee/releases/download/lychee-v0.24.2/lychee-aarch64-apple-darwin.tar.gz",
        "c9d3740ea2d891854d37116c9fba840f37b6e7c89d330e7db84ac333631c4977",
        "af111b5890746a863e60b4929720ab383337843ed15b701515871aa6e8817c2b",
      ),
      "darwin-x64": rel(
        "lycheeverse/lychee/releases/download/lychee-v0.24.2/lychee-x86_64-apple-darwin.tar.gz",
        "887503a9cff667d322b8d0892b40bf49976eb9507af8483220a3706cdad55978",
        "db236f940ad0dbe02b8c3e12ac0f7b7dcae15be02bb5fb1868def5026b5e01e7",
      ),
    },
  },
};

export function resolveToolSpec(name: string): ManagedToolSpec {
  if (!Object.hasOwn(MANAGED_TOOLS, name)) {
    throw new Error(
      `Unknown managed tool "${name}". Expected one of: ${Object.keys(MANAGED_TOOLS).join(", ")}`,
    );
  }
  return MANAGED_TOOLS[name as ManagedToolName];
}

function hasGlibcRuntime(): boolean {
  const report = process.report?.getReport?.() as
    { readonly header?: { readonly glibcVersionRuntime?: string } } | undefined;
  return Boolean(report?.header?.glibcVersionRuntime);
}

export function resolveHostRelease(
  spec: ManagedToolSpec,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  options: { readonly isGlibc?: boolean } = {},
): ReleaseSpec {
  if (platform === "linux") {
    const isGlibc = options.isGlibc ?? hasGlibcRuntime();
    if (!isGlibc) {
      throw new Error(`Unsupported Linux libc (musl/non-glibc) for ${spec.name} ${spec.version}`);
    }
  }
  const key = `${platform}-${arch}` as HostTarget;
  if (!Object.hasOwn(spec.releases, key)) {
    throw new Error(`Unsupported host target "${key}" for ${spec.name} ${spec.version}`);
  }
  return spec.releases[key];
}
