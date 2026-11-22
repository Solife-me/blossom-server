# Selects the Deno runtime used to build and run Blossom Server.
#
# Deno compiles its TLS trust store into the binary — the Mozilla CA bundle
# shipped by `webpki-roots` — instead of reading the operating system CA
# bundle. Deno 2.9.8 is the first release that drops the certificate roots
# whose intermediate CA private keys were compromised in October 2026 (emSign
# ECC Root CA - G3, emSign Root TLS CA - G3, and AAA Certificate Services).
#
# An older runtime still accepts chains that anyone holding one of those keys
# could forge, which exposes every outbound TLS connection the server makes:
# mirror fetches, S3 storage endpoints, remote libSQL/Turso, and Nostr relays.
#
# Nixpkgs has not shipped a fixed Deno yet, so evaluation fails instead of
# producing a package with a vulnerable TLS verifier. Once it does, bump the nixpkgs lock in
# flake.lock and refresh the fixed-output hashes with:
#
#   deno task update:nix-hashes
{ pkgs }:
let
  minimumVersion = "2.9.8";
  deno = pkgs.deno;
in
{
  inherit minimumVersion;

  # The Deno to build and run with. Fail closed: using the system CA store is
  # insufficient because the fixed verifier also rejects the compromised
  # intermediate public keys when they are cross-signed by another root.
  deno =
    if builtins.compareVersions deno.version minimumVersion >= 0 then
      deno
    else
      throw ''
        nixpkgs ships Deno ${deno.version}, but Blossom Server requires Deno >= ${minimumVersion}.
        Deno validates outbound TLS against the trust store compiled into the binary.
        Deno < ${minimumVersion} still trusts the certificate roots whose intermediate CA keys were
        compromised in October 2026 and lacks the compromised-key denylist. Bump the nixpkgs lock in
        flake.lock once it ships Deno >= ${minimumVersion}, then run: deno task update:nix-hashes
      '';
}
