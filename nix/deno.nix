# Use the same patched Deno as the container until nixpkgs catches up.
# The flake currently targets x86_64-linux only.
{ pkgs }:
let
  minimumVersion = "2.9.9";
  pinnedDeno = pkgs.stdenvNoCC.mkDerivation {
    pname = "deno";
    version = minimumVersion;
    src = pkgs.fetchurl {
      url = "https://github.com/denoland/deno/releases/download/v${minimumVersion}/deno-x86_64-unknown-linux-gnu.zip";
      sha256 = "96d071a7efe3104f3aab665ea4cfd7be8268a9b0e1ecdb4648b0108da91dd909";
    };
    nativeBuildInputs = [ pkgs.unzip pkgs.autoPatchelfHook ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib ];
    sourceRoot = ".";
    installPhase = "install -Dm755 deno $out/bin/deno";
    meta.mainProgram = "deno";
  };
in
{
  inherit minimumVersion;
  deno = if pkgs.lib.versionAtLeast pkgs.deno.version minimumVersion then pkgs.deno else pinnedDeno;
}
