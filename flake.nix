{
  description = "kula: git, with a map";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };
        version = "0.3.0";

        kula = pkgs.rustPlatform.buildRustPackage {
          pname = "kula";
          inherit version;
          src = pkgs.lib.cleanSource ./.;
          cargoLock.lockFile = ./Cargo.lock;
          nativeCheckInputs = [ pkgs.git ];
          meta = with pkgs.lib; {
            description = "Local-first git client with a knowledge-graph view";
            homepage = "https://github.com/A12N4V/kula";
            license = licenses.mit;
            mainProgram = "kula";
          };
        };
      in {
        packages.default = kula;
        apps.default = flake-utils.lib.mkApp { drv = kula; };
        devShells.default = pkgs.mkShell {
          packages = with pkgs; [ cargo rustc clippy rustfmt git ];
        };
      });
}
