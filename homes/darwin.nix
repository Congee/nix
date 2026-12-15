{ config, pkgs, lib, ... } @ inputs:

let
  ln = import ./ln.nix { inherit config lib; };
  nur = pkgs.nur.repos.congee;

  # Reclaims disk in the shape of `nh clean all --ask`; the site table lives in the script.
  disk-doctor = pkgs.writeShellScriptBin "disk-doctor"
    (builtins.readFile ../scripts/disk-doctor.sh);

  # TCC keys bare CLI binaries by path, so run claude from a fixed one.
  claude-code = pkgs.llm-agents.claude-code;
  claude-bin = "${config.home.homeDirectory}/.local/libexec/claude/claude";
in
{
  imports = [
    ./common.nix
    ./ios-sideload-refresh.nix
  ];

  home.packages = with pkgs; [
    dbeaver-bin
    hidden-bar
    plistwatch
    # nerd-fonts.code-new-roman
    swiftdefaultapps # swda getUTIs | rg -i mpv
    wireshark
    mtr
    stats
    docker docker-credential-helpers
    (pkgs.oxker.overrideAttrs (_: { doCheck = false; })) # help-panel snapshot test asserts a macOS keymap label and fails to build on darwin
    macmon
    nur.llmster nur.rapid-mlx  # MLX (Apple-Silicon) tools; darwin-only, moved from common.nix
    pinentry_mac
    pngpaste  # darwin-only; was in common.nix but unavailable on linux
    nur.siril # NUR build is aarch64-darwin only
    applesauce
    # (writeScriptBin "realpath" ''${coreutils}/bin/realpath "$@"'')
    swift-format
    (pkgs.writeShellScriptBin "ggrep" "exec -a $0 ${gnugrep}/bin/grep $@")
    (pkgs.writeShellScriptBin "gsed" "exec -a $0 ${gnused}/bin/sed $@")
    (pkgs.writeShellScriptBin "timeout" ''exec ${pkgs.perl}/bin/perl -e 'alarm shift; exec @ARGV' "$@"'')
    disk-doctor
  ];

  home.file."Library/Application Support/lspmux/config.toml".text = ''
    pass_environment = [ "PATH" ]
    log_filters = "trace"
  '';

  launchd.agents.lspmux = {
    enable = true;
    config = {
      ProgramArguments = [ "${config.home.homeDirectory}/.nix-profile/bin/lspmux" "server" ];
      StandardErrorPath = "/tmp/lspmux.err";
      StandardOutPath = "/tmp/lspmux.out";
      RunAtLoad = true;
      KeepAlive = true;
    };
  };

  # Report only — deleting is always a deliberate `disk-doctor --ask`.
  launchd.agents.disk-doctor-report = {
    enable = true;
    config = {
      ProgramArguments = [ "${disk-doctor}/bin/disk-doctor" ];
      StartCalendarInterval = [ { Day = 1; Hour = 4; } ];
      StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/disk-doctor.log";
      StandardOutPath = "${config.home.homeDirectory}/Library/Logs/disk-doctor.log";
    };
  };

  # Personal-team signing dies after 7 days and takes the sideloaded app with it.
  services.ios-sideload-refresh = {
    enable = true;
    apps.alfa = {
      bundleId = "me.congee.alfa";
      workdir = "${config.home.homeDirectory}/dev/Alfa";
      device = "Monad";
      command = [ "Tools/alfa-install.sh" ];
    };
  };

  home.activation.gsettings = lib.hm.dag.entryAfter ["writeBoundary"] ''
    # The system ncurses 5.7 is too old to have terminfo of tmux-256color
    find $HOME/.terminfo -name tmux-256color -delete 2>/dev/null || true
    mkdir -p $HOME/.terminfo
    zsh -c '/usr/bin/tic -x =(${pkgs.ncurses}/bin/infocmp -x tmux-256color)'
  '';

  # Copies keep a stable path, so TCC grants survive updates instead of piling up per store path.
  targets.darwin.linkApps.enable = false;
  targets.darwin.copyApps.enable = true;

  programs.claude-code.package = pkgs.runCommand "claude-code-${claude-code.version}" {
    inherit (claude-code) version meta;
  } ''
    mkdir -p $out/bin
    substitute ${claude-code}/bin/claude $out/bin/claude \
      --replace-fail ${claude-code}/bin/.claude-wrapped ${claude-bin}
    chmod +x $out/bin/claude
  '';
  # Rename over the old copy so running sessions keep their inode.
  home.activation.claude-bin = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    if ! cmp -s ${claude-code}/bin/.claude-wrapped ${claude-bin}; then
      run mkdir -p ${dirOf claude-bin}
      run rm -f ${claude-bin}.tmp
      run cp ${claude-code}/bin/.claude-wrapped ${claude-bin}.tmp
      run mv -f ${claude-bin}.tmp ${claude-bin}
    fi
  '';

  fonts.fontconfig.enable = true;
  xdg.configFile."fontconfig/fonts.conf".source = ln ../config/fonts.conf;
  home.sessionVariables = {
    FONTCONFIG_PATH = "${config.xdg.configHome}/fontconfig";
  };

  programs.chromium.enable = true;
  targets.darwin.defaults."io.ungoogled-software.ungoogled-chromium".PasswordManagerEnabled = false;
  programs.chromium.commandLineArgs = [
    "--no-first-run"
    "--disable-sync"
    "--remote-debugging-port=9222"
  ];
  programs.chromium.extensions = [
    { id = "cjpalhdlnbpafiamejdnhcphjbkeiagm"; } # ublock origin
  ];
  # The ungoogled-chromium cask ships no CLI and nixpkgs' build is Linux-only;
  # callPackage keeps the shim overridable so commandLineArgs still applies.
  programs.chromium.package = pkgs.callPackage ({ writeShellScriptBin, commandLineArgs ? "" }:
    writeShellScriptBin "chromium" ''
      exec /Applications/Chromium.app/Contents/MacOS/Chromium ${commandLineArgs} "$@"
    '') { };

  # Point oxker at OrbStack's docker socket. $HOME is kept literal (single-quoted
  # in the generated alias) so it resolves at runtime and the absolute home path
  # is never baked into the nix store.
  programs.zsh.shellAliases.oxker = ''oxker --host "unix://$HOME/.orbstack/run/docker.sock"'';

  programs.alacritty.enable = true;
  programs.alacritty.package = pkgs.alacritty;
  programs.wezterm.enable = false;
  programs.wezterm.package = pkgs.wezterm;
  home.file.".config/alacritty/alacritty.yml".source = ln ../config/alacritty.macos.yml;

  # ~/.zprofile is managed by common.nix via programs.zsh.profileExtra; declaring
  # it again here would collide with the zsh module's generated ~/.zprofile.
  home.file.".zshrc.mac".source = ln ../config/.zshrc.mac;
}
