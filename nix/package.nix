{
  pkgs,
  src,
  version,
}:
let
  inherit (pkgs) lib;

  # The pinned nixpkgs revision currently provides Deno 2.9.4. Use the
  # upstream 2.9.8 binary until nixpkgs catches up; 2.9.8 is the first release
  # that distrusts the compromised eMudhra intermediates (CVE-2026-111943).
  denoPatched = pkgs.stdenvNoCC.mkDerivation {
    pname = "deno";
    version = "2.9.8";

    src = pkgs.fetchurl {
      url = "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip";
      sha256 = "sha256-6JCXW8JUmAe7zAtYT/r9pyzHyTNJ3ZnIBIPdeE9sRgk=";
    };

    nativeBuildInputs = [
      pkgs.autoPatchelfHook
      pkgs.unzip
    ];
    buildInputs = [ pkgs.stdenv.cc.cc.lib ];

    sourceRoot = ".";
    installPhase = ''
      runHook preInstall
      install -Dm755 deno "$out/bin/deno"
      runHook postInstall
    '';

    meta = {
      description = "Secure runtime for Blossom Server";
      homepage = "https://deno.com";
      license = lib.licenses.mit;
      mainProgram = "deno";
      platforms = [ "x86_64-linux" ];
    };
  };

  clientBundle = pkgs.buildDenoBundle {
    pname = "blossom-server-client";
    inherit version src;
    deno = denoPatched;

    configFile = "src/landing/client/deno.json";
    lockFile = "src/landing/client/deno.lock";
    entrypoint = "src/landing/client/index.tsx";
    bundleName = "client.js";

    bundleFlags = [
      "--minify"
      "--platform=browser"
    ];

    hash = "sha256-Ke0Ml/1j5Az8P3QFlOZr7mgNXUud3ajYCm3fU4JIBZE=";
  };

  styles = pkgs.runCommand "blossom-server-styles-${version}.css" {
    nativeBuildInputs = [ pkgs.tailwindcss ];
  } ''
    cd ${src}
    tailwindcss \
      -c tailwind.config.js \
      -i src/landing/styles/input.css \
      -o "$out" \
      --minify
  '';

  blossom-server = pkgs.buildDenoApplication {
    pname = "blossom-server";
    inherit version src;
    deno = denoPatched;

    entrypoint = "main.ts";
    denoDepsHash = "sha256-zfCSFK/ShfjcRX4s8CzxYCfkKYQhNBweGKg9V0/JfhQ=";
    runtimeInputs = [ pkgs.ffmpeg ];
    runFlags = [
      "-P"
      "--vendor"
      "--node-modules-dir=auto"
    ];

    postPatch = ''
      cp ${clientBundle}/client.js public/client.js
      cp ${styles} public/styles.css
    '';

    meta = {
      description = "Deno-based Blossom blob storage server";
      homepage = "https://github.com/hzrd149/blossom-server";
      license = lib.licenses.mit;
    };
  };
in
{
  default = blossom-server;
  deno = denoPatched;
  inherit blossom-server clientBundle styles;
  denoDeps = blossom-server.denoDeps;
}
