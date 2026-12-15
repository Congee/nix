{ config, pkgs, lib, ... }:

let
  ln = import ./ln.nix { inherit config lib; };
  nur = pkgs.nur.repos.congee;
in
{
  imports = [ ./paseo.nix ];

  home.enableNixpkgsReleaseCheck = false;

  home.packages = with pkgs; [

    # wayland
    quickshell  # top bar, config/quickshell
    wayland-utils
    wayfire
    wayfirePlugins.wcm  # wayfire config manager
    swaynotificationcenter  # notifacation daemon
    gtk-layer-shell
    wtype wlrctl
    aml  # vnc server
    wev  # like xev to show keyboard events
    pamixer  # pamixer to control volume
    wlay  # graphical output management
    pavucontrol
    playerctl  # prev/next/play/pause music
    wayshot grim slurp swappy # screenshot
    imv  # image viewer
    wayvnc
    wf-recorder
    nautilus
    zenity  # --color-selection
    unstable.kanshi  # nixpkgs-wayland pin needs dropped libvarlink
    tuigreet  # display/login manager (moved out of greetd.* in newer nixpkgs)
    handlr xdg-utils  # xdg-open
    xvfb-run
    procs psmisc  # pstree, fuser
    progress
    lshw hardinfo2
    ltrace
    trace-cmd kernelshark
    weechat
    mold
    libtree
    bind  # dig
    iw wirelesstools impala  # iwconfig

    inotify-tools
    powertop
    wavemon  # wifi signal strength
    pciutils  # lspci
    usbutils  # lsusb
    guvcview
    onedrive
    tlaplus
    tlaplusToolbox
    # losslesscut-bin
    sqlite

    virtualgl # glxinfo

    nerdctl
    buildkit
    pinentry-gnome3
    (lib.lowPrio pinentry-curses)  # bin/pinentry stays gnome3
    wl-clipboard
    # goldendict-ng
    evolution
    element-desktop

    # wireshark: see programs.wireshark in hosts/blackbox
    termshark
    # tdesktop  # telegram
    musescore
    thunderbird
    qq
    slack
    postman
    obsidian
    charles
    zoom-us
    mpv
    nur.qingjian  # qingjian-settings app; the IME itself is a fcitx5 addon below
    (writeShellScriptBin "whereami" ''${geoclue2}/libexec/geoclue-2.0/demos/where-am-i "$@"'')

    nerd-fonts.caskaydia-cove
    nerd-fonts.code-new-roman

    glib
    # FIXME: No schemas installed https://github.com/NixOS/nixpkgs/issues/72282
    # https://github.com/NixOS/nixpkgs/blob/28a0d6d7a2c80f7bd6975312bfd0470fae2486e2/pkgs/development/libraries/gtk/3.x.nix#L204
    # FIXME: wrapProgram?
    # wrapGAppsHook should do it https://github.com/NixOS/nixpkgs/pull/32210
    gsettings-desktop-schemas
    capitaine-cursors
  ];

  i18n.inputMethod.enable = true;
  i18n.inputMethod.type = "fcitx5";
  i18n.inputMethod.fcitx5.addons = with pkgs; [
    # git clone --depth 1 https://github.com/gaboolic/rime-frost ~/.local/share/fcitx5/rime
    # rime-data # default for debugging
    fcitx5-rime
    fcitx5-nord
    nur.qingjian  # fcitx5 addon; needs the qingjian-server service below
  ];
  # Engine for the qingjian addon. Config: ~/.config/qingjian/config.toml
  systemd.user.services.qingjian-server = {
    Unit.Description = "Qingjian input method server";
    Unit.After = [ "graphical-session.target" ];
    Service.ExecStart = lib.getExe nur.qingjian;
    Service.Restart = "on-failure";
    Service.RestartSec = 2;
    Install.WantedBy = [ "default.target" ];
  };
  i18n.inputMethod.fcitx5.waylandFrontend = false;
  xdg.configFile."fcitx5/profile".source = ln ../config/fcitx5/profile;
  xdg.configFile."fcitx5/conf/classicui.conf".source = ln ../config/fcitx5/conf/classicui.conf;
  home.file.".local/share/fcitx5/rime/default.custom.yaml".source = ln ../config/rime/default.custom.yaml;

  home.file.".zshrc.linux".source = ln ../config/.zshrc.linux;

  home.file.".cargo/config.toml".text = ''
    [target.x86_64-unknown-linux-gnu]
    linker = "${pkgs.llvmPackages_latest.clang.outPath}/bin/clang"
    rustflags = [
      "-C", "link-arg=-fuse-ld=${pkgs.mold.outPath}/bin/mold",
      # "-C", "link-arg=-fuse-ld=${pkgs.llvmPackages_latest.lld.outPath}/bin/lld",
      # "-C", "link-arg=-fuse-ld=gold",
    ]
  '';

  xdg.configFile."kanshi/config".source = ln ../config/kanshi.conf;
  # services.kanshi.enable = true;
  # services.kanshi.systemdTarget = "graphical.target";

  # Launcher + clipboard history; started from wayfire.conf [autostart]
  programs.vicinae.enable = true;
  programs.vicinae.settings = {
    keybinding = "emacs";  # C-n / C-p
    # Free C-p / C-n for navigation (C-S-p is action.pin)
    keybinds."open-search-filter" = "control+shift+F";
    keybinds."action.new" = "control+shift+N";
    font.normal.size = 14;  # unset picks ~10.5
    launcher_window.size = { width = 1078; height = 672; };  # 1.4x, same aspect
    launcher_window.opacity = 0.8;  # < 1 so wayfire's [blur] shows through
  };

  # pdf
  programs.zathura.enable = true;
  programs.zathura.package = pkgs.zathura;

  programs.obs-studio.enable = false;
  programs.obs-studio.package = [pkgs.obs-studio];
  programs.obs-studio.plugins = [pkgs.obs-studio-plugins.wlrobs];

  # String path, not ../config: links the live checkout so edits hot-reload
  xdg.configFile."quickshell".source = ln "${config.home.homeDirectory}/.nix/config/quickshell";

  xdg.configFile."wayfire.ini".source = ln ../config/wayfire.conf;

  fonts.fontconfig.enable = true;
  xdg.configFile."fontconfig/fonts.conf".source = ln ../config/fonts.conf;

  programs.alacritty.enable = true;
  programs.alacritty.package = pkgs.alacritty;
  # Generated (not a live symlink) so the hardcoded home path stays out of git:
  # @HOME@ is substituted with the real home directory at build time.
  home.file.".config/alacritty/alacritty.yml".text =
    builtins.replaceStrings [ "@HOME@" ] [ config.home.homeDirectory ]
      (builtins.readFile ../config/alacritty.nixos.yml);

  home.sessionVariables = {
    # https://github.com/NixOS/nixpkgs/issues/91218#issuecomment-822142127
    MOZ_ENABLE_WAYLAND = "1";
    MOZ_DBUS_REMOTE = "1";  # electron 12 uses XWayland. apps cannot open link to firefox
    XDG_CURRENT_DESKTOP = "Wayfire";
    XDG_SESSION_TYPE = "wayland";
  };

  programs.chromium.enable = true;
  programs.chromium.package = pkgs.ungoogled-chromium;
  programs.chromium.extensions = [
    { id = "cjpalhdlnbpafiamejdnhcphjbkeiagm"; } # ublock origin
    { id = "laankejkbhbdhmipfmgcngdelahlfoji"; }  # stayfocused
  ];

  programs.firefox.enable = true;
  programs.firefox.package = pkgs.firefox;
  programs.firefox.configPath = "${config.xdg.configHome}/mozilla/firefox";
  programs.firefox.profiles.default = {
    id = 0;  # means default
    isDefault = true;  # also sets to default if id is not 0
    path = "40rx423a.default";  # keep using the auto-generated default path

    # This creates the user.js that overrides settings of the default prefs.js.
    # Safe!
    settings = {
      # FIXME: not working, why?
      "ui.key.accelKey" = 17;  # 91 -> Super, 17 -> Control
      "layout.css.devPixelsPerPx" = "1.25";  # HiDPI scaling factor
      # A NixOS issue. It always asks if it's the default browser
      "browser.shell.checkDefaultBrowser" = false;
      "media.ffmpeg.vaapi.enabled" = true;
      "browser.urlbar.resultMenu.keyboardAccessible" = false;
      "browser.urlbar.quickactions.enabled" = true;
      "browser.urlbar.clickSelectsAll" = false;
    };
  };

  gtk.enable = true;
  gtk.colorScheme = "dark";
  gtk.font.name = "Noto Sans";
  gtk.font.package = pkgs.noto-fonts;
  gtk.theme.name = "Dracula";
  gtk.theme.package = pkgs.dracula-theme;
  gtk.gtk4.theme = config.gtk.theme;  # keep legacy default (stateVersion < 26.05)
  gtk.iconTheme.name = "Papirus-Dark-Maia";  # Candy and Tela also look good
  gtk.iconTheme.package = pkgs.papirus-maia-icon-theme;
  gtk.gtk3.extraConfig = {
    gtk-key-theme-name    = "Emacs";
    gtk-icon-theme-name   = "Papirus-Dark-Maia";
    gtk-cursor-theme-name = "capitaine-cursors";
  };
  dconf.settings = {
    "org/gnome/desktop/interface" = {
      gtk-key-theme = "Emacs";
      cursor-theme = "Capitaine Cursors";
    };
  };
  xdg.systemDirs.data = [
    "${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}"
    "${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}"
  ];

  # gtk.gtk3.extraCss = ''
  #   bind "<super>c" { "copy-clipboard"  () };
  #   bind "<super>v" { "paste-clipboard" () };
  #   bind "<super>x" { "cut-clipboard"   () };
  # '';

  # home.activation.gsettings = lib.hm.dag.entryAfter ["writeBoundary"] ''
  #   # https://askubuntu.com/questions/140255/how-to-override-the-new-limited-keyboard-repeat-rate-limit
  #   $DRY_RUN_CMD gsettings set org.gnome.desktop.peripherals.keyboard repeat-interval 24
  #   $DRY_RUN_CMD gsettings set org.gnome.desktop.peripherals.keyboard delay 300

  #   $DRY_RUN_CMD gsettings set org.gnome.desktop.session idle-delay $((60 * 15))  # black screen
  #   $DRY_RUN_CMD gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type 'suspend'
  #   $DRY_RUN_CMD gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-timeout $((60 * 45))

  #   # Super_L already does the job, no need for <Super>s
  #   $DRY_RUN_CMD gsettings set org.gnome.shell.keybindings toggle-overview '[]'
  #   $DRY_RUN_CMD gsettings set org.gnome.shell.keybindings toggle-application-view '[]'  # I don't need <Super>a
  #   $DRY_RUN_CMD gsettings set org.gnome.shell.keybindings toggle-message-tray "['<Super>m']"  # remove <Super>v

  #   # The concept of tab, window, and application are not so different in gnome
  #   # $DRY_RUN_CMD gsettings set org.gnome.desktop.wm.keybindings close "['<Super>q']"

  #   # Show Activities
  #   # $DRY_RUN_CMD gsettings set org.gnome.desktop.wm.keybindings panel-main-menu "['<Super>Space']"
  #   # $DRY_RUN_CMD gsettings set org.gnome.mutter overlay-key ""

  #   $DRY_RUN_CMD gsettings set org.gnome.settings-daemon.plugins.media-keys previous "['<Super>a']"
  #   $DRY_RUN_CMD gsettings set org.gnome.settings-daemon.plugins.media-keys next "['<Super>s']"
  #   $DRY_RUN_CMD gsettings set org.gnome.settings-daemon.plugins.media-keys play "['<Super>d']"
  #   $DRY_RUN_CMD gsettings set org.gnome.settings-daemon.plugins.media-keys screensaver "['<Super>BackSpace']"

  #   # dconf dump / > dconf.settings
  #   $DRY_RUN_CMD dconf write /org/gnome/shell/enabled-extensions "['openweather-extension@jenslody.de', 'appindicatorsupport@rgcjonas.gmail.com', 'no-title-bar@jonaspoehler.de']"
  # '';
}
