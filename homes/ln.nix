# mkOutOfStoreSymlink, but a repo path links into live ~/.nix, not the flake's store copy GC deletes:
#   ln ../config/kanshi.conf        -> ~/.nix/config/kanshi.conf
#   ln "${kitty_search}/search.py"  -> unchanged
{ config, lib }:
path: config.lib.file.mkOutOfStoreSymlink (if lib.isPath path
  then "${config.home.homeDirectory}/.nix/${lib.removePrefix "${toString ../.}/" (toString path)}"
  else path)
