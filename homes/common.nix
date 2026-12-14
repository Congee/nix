{ config, pkgs, lib, nixpkgs, username, ... }:

let
  ln = config.lib.file.mkOutOfStoreSymlink;
  nur = pkgs.nur.repos.congee;

  # The stock lua grammar can't parse the v2.1 syntax extensions, and one ERROR
  # node costs highlighting for the rest of the file. Same v0.5.0 nvim bundles;
  # queries live in config/nvim/queries/lua.
  treeSitterLuaExt = pkgs.tree-sitter.buildGrammar {
    language = "lua";
    version = "0.5.0";
    generate = true;  # the patch touches grammar.js, so src/parser.c is stale
    patches = [ ./tree-sitter-lua-luajit.patch ];
    src = pkgs.fetchFromGitHub {
      owner = "tree-sitter-grammars";
      repo = "tree-sitter-lua";
      rev = "v0.5.0";
      hash = "sha256-VzaaN5pj7jMAb/u1fyyH6XmLI+yJpsTlkwpLReTlFNY=";
    };
  };
  kitty_resize = pkgs.stdenvNoCC.mkDerivation {
    name = "kitty_resize";
    version = "0";
    src = pkgs.fetchFromGitHub {
      owner = "mrjones2014";
      repo = "smart-splits.nvim";
      rev = "v2.0.5";
      hash = "sha256-EqnSGTyADvIpHxN3jZxwetENdqv/XUossUzrEvLHHMk=";
    };
    phases = [ "unpackPhase" "buildPhase" ];
    buildPhase = ''
      mkdir $out
      cp $src/kitty/*.py $out/
    '';
  };
  kitty_search = pkgs.stdenvNoCC.mkDerivation {
    name = "kitty_search";
    version = "0";
    src =pkgs.fetchFromGitHub {
      owner = "trygveaa";
      repo = "kitty-kitten-search";
      rev = "992c1f3";
      hash = "sha256-Xy4dH2fzEQmKfqhmotVDEszuTqoISONGNfC1yfcdevs=";
    };
    phases = [ "unpackPhase" "buildPhase" ];
    buildPhase = ''
      mkdir $out
      cp $src/search.py $src/scroll_mark.py $out/

      sed -i 's|@|@", "--to=unix:/tmp/kitty.socket|g' $out/search.py
      sed -i 's|loop.loop(handler)|loop.loop(handler)\n    call_remote_control(["resize-window", "--self", "--axis=reset"])|' $out/search.py
    '';
  };
  kitty_pyapi = pkgs.runCommand "kitty-pyapi" { } ''
    cd ${pkgs.kitty.src}
    find kitty kittens \( -name '*.py' -o -name '*.pyi' \) -exec install -Dm644 {} $out/{} \;
  '';
in
{
  imports = [ ./pi.nix ];
  manual.manpages.enable = false;
  # Home Manager needs a bit of information about you and the
  # paths it should manage.
  home.username = username;
  home.homeDirectory = if pkgs.stdenv.hostPlatform.isDarwin then "/Users/${username}" else "/home/${username}";
  # xdg.configFile."nixpkgs/home.nix".source = ln ./home.nix;

  # This value determines the Home Manager release that your
  # configuration is compatible with. This helps avoid breakage
  # when a new Home Manager release introduces backwards
  # incompatible changes.
  #
  # You can update Home Manager without changing this value. See
  # the Home Manager release notes for a list of state version
  # changes in each release.
  home.stateVersion = "21.11";

  # NOTE: remember to run darwin-rebuild or nixos-rebuild to have
  # `nix registry list` to output the latest nixpkgs after doing
  # `nix flake lock --update-input nixpkgs`
  # https://nix.dev/manual/nix/2.18/command-ref/new-cli/nix3-registry#description
  # https://rycee.gitlab.io/home-manager/options.xhtml#opt-nix.registry
  nix.registry.nixpkgs = {
    flake = nixpkgs;
    from = { id = "nixpkgs"; type = "indirect"; };
    to = { type = "path"; path = nixpkgs.outPath; };
  };

  programs.home-manager.enable = true;  # to use the unstable in nix-channel

  # nix-collect-garbage deletes ~/.nix-profile's target: HM standalone installs
  # home.packages into the default `nix profile` for PATH, but nothing GC-roots
  # that profile (unlike the home-manager profile), so GC reclaims it and
  # ~/.nix-profile dangles. Root it here, after installPackages. The added root
  # (bottom) pins the same user-env ~/.nix-profile resolves to:
  #
  #   ~/.nix-profile
  #     -> ~/.local/state/nix/profiles/profile
  #       -> profile-N-link
  #         -> /nix/store/...-user-environment    <- git, lean-ctx, lspmux, ...
  #   /nix/var/nix/gcroots/auto/<hash>
  #     -> ~/.local/state/home-manager/gcroots/profile
  #       -> /nix/store/...-user-environment       (same path; the new GC root)
  home.activation.rootDefaultProfile = lib.hm.dag.entryAfter [ "installPackages" ] ''
    profile="$(readlink -f "$HOME/.nix-profile")"
    if [ -n "$profile" ] && [ -e "$profile" ]; then
      gcroots="''${XDG_STATE_HOME:-$HOME/.local/state}/home-manager/gcroots"
      run mkdir -p "$gcroots"
      run nix-store --realise "$profile" --add-root "$gcroots/profile" > /dev/null
    fi
  '';

  nixpkgs.config.allowUnfree = true;
  home.packages = with pkgs; [
    leetcode-cli

    exiftool
    qrencode
    difftastic
    delta
    expect
    # man-pages
    pandoc
    gnumake
    moreutils # sponge
    up
    jo
    jq
    jiq
    yq
    tree
    fd
    ripgrep
    ast-grep
    croc
    unzip
    binutils  # ar for libluajit.a
    socat
    ccache
    # racket
    python3 uv
    supabase-cli stripe-cli
    nodejs_latest (pnpm.override { nodejs-slim = nodejs-slim_latest; }) bun # pnpm bundles its own node
    claude-monitor
    nur.engram
    llm-agents.skills llm-agents.lean-ctx
    agent-browser
    yarn
    nur.sentry sentry-cli
    duf gdu dua dust # nix-du
    bottom btop
    bandwhich
    procs
    curlie xh
    lsd
    doggo
    gitstatus
    git-fire git-imerge git-trim git-machete
    sl
    gti
    cmatrix
    cowsay
    lolcat
    doge
    fortune
    file
    zip
    # zbar  # qrcode
    p7zip
    unar
    yamlfmt
    nix-search-cli
    nix-weather
    nix-inspect
    nix-output-monitor
    nixfmt
    nix-index
    nix-tree
    nix-diff  # diff .drv files
    statix  # nix linter
    manix
    patchelf
    lsof
    watchexec
    exercism
    litecli
    zola
    cloudflared
    doctl civo
    hostctl
    nmap
    # fx  # json viewer. I don't like cli written in js tho
    mkcert  # https on localhost
    cargo  # for shell completion
    cargo-edit
    cargo-clone  # download .crate files
    cargo-generate
    cargo-show-asm
    cargo-expand
    cargo-deny
    lspmux
    # gdb
    # gdbgui
    scc
    navi # cheat sheet
    # # haskellPackages.stack
    # haskellPackages.cabal-install
    # haskellPackages.ghc
    # # haskellPackages.haskell-language-server
    # haskellPackages.implicit-hie
    # haskellPackages.hoogle
    rbw
    yt-dlp-light
    ffmpeg
    imagemagick
    viu # imgcat abstraction
    # llvmPackages_latest.clang also ships this binary but bin/cc is in
    # conflict with gcc/*/bin/cc
    shellcheck
    jwt-cli

    # vscode-langservers-extracted # json-lsp bin/vscode-json-languageserver
    # autopep8
    bash-language-server
    biome
    buf
    ty
    clang-tools
    ctop
    docker-compose-language-service
    dockerfile-language-server
    docker-language-server
    harper
    helm-ls
    luajit luajitPackages.luarocks
    markdownlint-cli2 mermaid-cli
    # mesonlsp
    nil
    ruff

    stylua
    typescript-language-server
    vtsls vue-language-server
    nur.some-sass-language-server
    emmylua-ls
    vim-language-server
    yaml-language-server
    tombi
    tree-sitter

    # ◍ markdownlint (keywords: markdown)


    skaffold
    # hadolint  # lint Dockerfile
    # for k3s + helm without sudo `kubectl config view --raw >~/.kube/config`
    kubernetes-helm  # kept for zsh-completion
    kustomize
    helmfile
    kubectl
    dive
    # kubectl-tree
    # kompose
    sops age rage ssh-to-age

    flac
    shntool
    # cuetools

    act # run github actions locally

    tmate
    tmux
    tmuxinator
    zsh-forgit # for completions
  ];

  xdg.enable = true;

  programs.nh.enable = true;

  programs.codex.package = pkgs.llm-agents.codex;
  programs.codex.enable = true;
  programs.claude-code = {
    enable = true;
    package = lib.mkDefault pkgs.llm-agents.claude-code;
    # Writable, so /config and permission prompts can still save to it.
    mutableSettings = true;
    # Echoes the engine's JSON to the statusline mod, for effort and thinking.
    settings.statusLine = {
      type = "command";
      command = "cat";
    };
  };
  # One link each: programs.claude-code.plugins links each file, breaking the mod's types.
  home.file."${config.programs.claude-code.configDir}/skills/statusline".source = ../config/claude/statusline;
  home.file."${config.programs.claude-code.configDir}/skills/view".source = ../config/claude/view;

  # Follows programs.chromium, so the launched browser carries its flags.
  home.file.".agent-browser/config.json" = lib.mkIf config.programs.chromium.enable {
    text = builtins.toJSON {
      headed = true;
      executablePath = lib.getExe config.programs.chromium.finalPackage;
      args = "--no-startup-window"; # else headed Chrome adds an untracked blank tab
    };
  };

  programs.k9s.enable = true;
  programs.k9s.plugins = {
    #--- Create debug container for selected pod in current namespace
    # See https://kubernetes.io/docs/tasks/debug/debug-application/debug-running-pod/#ephemeral-container
    debug = {
      shortCut = "Shift-D";
      description = "Add debug container";
      dangerous = true;
      scopes = [ "containers" ];
      command = "kubectl";
      background = false;
      confirm = true;
      args = [
        "-c"
        ''kubectl debug -it --context $CONTEXT -n=$NAMESPACE $POD --target=$NAME --image=nicolaka/netshoot:v0.14 --profile=sysadmin --share-processes -- bash''
      ];
    };
  };

  programs.direnv.enable = true;
  # https://github.com/NixOS/nixpkgs/issues/507531
  programs.direnv.package = pkgs.direnv.overrideAttrs (_: { doCheck = false; });
  programs.direnv.nix-direnv.enable = true;
  # HM's hook embeds the store path; GC breaks it in long-lived shells
  programs.direnv.enableZshIntegration = false;

  # https://github.com/philocalyst/infat
  # https://apple.stackexchange.com/questions/49447/revert-filetype-association
  # https://stackoverflow.com/questions/16943819/where-do-uti-come-from
  # defaults read com.apple.LaunchServices/com.apple.launchservices.secure
  programs.kitty.enable = true;
  # Developer-signed, so TCC keys grants by bundle id, not by store path.
  programs.kitty.package = if pkgs.stdenv.hostPlatform.isDarwin then pkgs.kitty-bin else pkgs.kitty;
  programs.kitty.darwinLaunchOptions = [
    "--single-instance"
    "--override=allow_remote_control=socket-only"
    "--listen-on=unix:/tmp/kitty.socket"
    "--session=~/.local/state/kitty/last.kitty-session"
  ];
  # https://github.com/kovidgoyal/kitty-themes/tree/master/themes
  programs.kitty.themeFile = "OneDark-Pro";
  programs.kitty.extraConfig = builtins.readFile ../config/kitty/kitty.conf;
  # kitty's python API ships only in its source tree, so the kittens below
  # have nothing to resolve `kitty.*` against without this.
  xdg.configFile."kitty/pyproject.toml".text = ''
    [tool.ty.environment]
    extra-paths = [ "${kitty_pyapi}" ]
  '';
  xdg.configFile."kitty/search.py".source = ln "${kitty_search}/search.py";
  xdg.configFile."kitty/scroll_mark.py".source = ln "${kitty_search}/scroll_mark.py";
  xdg.configFile."kitty/neighboring_window.py".source = ln "${kitty_resize}/neighboring_window.py";
  xdg.configFile."kitty/relative_resize.py".source = ln "${kitty_resize}/relative_resize.py";
  xdg.configFile."kitty/watcher.py".source = ln ../config/kitty/watcher.py;
  xdg.configFile."kitty/tab_bar.py".source = ln ../config/kitty/tab_bar.py;
  xdg.configFile."kitty/startup_session".source = ln ../config/kitty/startup_session;
  # watcher.py saves the session here on quit; fall back to startup_session
  home.activation.kittyLastSession = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    f="$HOME/.local/state/kitty/last.kitty-session"
    [ -e "$f" ] || run install -Dm644 ${../config/kitty/startup_session} "$f"
  '';

  # must be put before zsh, or some zsh settings are overriden
  # programs.tmux.enable = true;
  # programs.tmux.tmuxinator.enable = true;
  home.file.".tmux.conf".text = with pkgs;
  (builtins.readFile ../config/.tmux.conf) + lib.optionalString stdenv.hostPlatform.isDarwin
  ''
    # Make pam_tid.so work in tmux
    __helper="${pam-reattach}/bin/reattach-to-session-namespace";
    set-option -g default-command "$__helper zsh"
  '';
  home.file.".tmuxinator.yml".source = ln ../config/.tmuxinator.yml;

  programs.zsh.enable = true;
  programs.zsh.dotDir = config.home.homeDirectory;
  # dotDir = $HOME makes home-manager's zsh module manage ~/.zprofile itself, so
  # the WSL NIX_PATH shim must go through profileExtra: a second
  # home.file.".zprofile" would be a rival manager of ~/.zprofile and collide at
  # build time ("Error installing file './.zprofile' outside $HOME"). The uname
  # guard inside makes it a no-op off WSL, so it's harmless on desktop/darwin.
  programs.zsh.profileExtra = builtins.readFile ../config/.zprofile;
  programs.zsh.plugins = [
    # OMG this is sick, aggresive
    # {
    #   name = "zsh-autocomplete";
    #   file = "zsh-autocomplete.plugin.zsh";
    #   src = builtins.fetchGit {
    #     url = "https://github.com/marlonrichert/zsh-autocomplete";
    #     rev = "306e221bfec548b8cb54f1cc333a13d02e4cbe80";
    #   };
    # }
    {
      name = "zsh-completions";
      file = "zsh-completions.plugin.zsh";
      src = "${pkgs.zsh-completions.overrideAttrs (final: prev: { postFixup = ''
        ln -s $out/share/zsh/site-functions $out/share/zsh/src
        install -D --target-directory=$out/share/zsh zsh-completions.plugin.zsh
      ''; } )}/share/zsh";
    }
    {
      name = "forgit";
      file = "forgit.plugin.zsh";
      src = "${pkgs.zsh-forgit}/share/zsh/zsh-forgit";
    }
    {
      name = "gitstatus";
      file = "gitstatus.prompt.zsh";
      src = "${pkgs.gitstatus}/share/gitstatus";
    }
    {
      name = "zsh-nix-shell";
      file = "nix-shell.plugin.zsh";
      src = "${pkgs.zsh-nix-shell}/share/zsh-nix-shell";
    }
  ];
  # programs.mcfly.enable = true;
  programs.zsh.enableCompletion = false;  # the nix-zsh-completions is too old;
  programs.zsh.initContent = lib.mkMerge [
    (lib.mkOrder 850 "autoload -U compinit && compinit")
    ''eval "$(direnv hook zsh)"''
    (lib.mkOrder 1200 (builtins.concatStringsSep "\n" [
      (builtins.replaceStrings [ "@USERNAME@" ] [ username ] (builtins.readFile ../config/.zshrc))
      # it's already set but not inherited to home-manager zsh
      ''export GPG_TTY="$(tty)"''
    ]))
  ];
  # tmux new sessions do not source .zshrc which is for an _interactive_ shell.
  # .zprofile -> .zshrc -> .zlogin -> .zlogout, in that sourcing order
  home.file.".zlogin".source = ln ../config/.zlogin;
  home.activation.fpath = lib.hm.dag.entryAfter ["writeBoundary"] ''
    run mkdir -p ${config.xdg.dataHome}/zsh/site-functions
  '';
  xdg.dataFile."zsh/site-functions/_git-fixup".text = ''
    _git-fixup() { _arguments '1:commit:__git_recent_commits' }
  '';

  programs.dircolors.enable = true;

  programs.broot.enable = false;
  programs.readline.enable = true;
  programs.eza.enable = true;
  programs.zsh.shellAliases = { e = "${pkgs.eza}/bin/eza"; };

  programs.zoxide.enable = true;
  programs.zoxide.enableZshIntegration = true;

  programs.atuin.enable = true;
  programs.atuin.settings = {
    auto_sync = false;
    update_check = false;
    style = "compact";
    keys.prefix = "s";
  };
  programs.atuin.flags = [
    "--disable-up-arrow"
  ];
  programs.atuin.enableZshIntegration = true;

  programs.fzf.enable = true;
  programs.fzf.enableZshIntegration = true;
  programs.fzf.historyWidget.zsh.command = "";
  programs.fzf.defaultOptions = [
    "--bind alt-y:preview-up,alt-e:preview-down"
    "--bind alt-up:preview-top,alt-down:preview-bottom"
  ];

  # Need this environment to build some native stuff
  # nix shell nixpkgs#llvmPackages_14.clang nixpkgs#zig nixpkgs#tree-sitter
  programs.neovim.enable = true;
  programs.neovim.extraPackages = [pkgs.llvmPackages_latest.clang];
  programs.neovim.withPython3 = false;
  programs.neovim.withRuby = false;
  programs.neovim.viAlias = true;
  programs.neovim.withNodeJs = false;
  programs.neovim.sideloadInitLua = true; # xdg.configFile."nvim/init.lua".enable = false;
  # site/ outranks the parser nvim bundles; `lua` is left out of
  # _G.treesitter_ft_mod, so :TSUpdate never overwrites this.
  xdg.dataFile."nvim/site/parser/lua.so".source = "${treeSitterLuaExt}/parser";
  home.activation.nvim = lib.hm.dag.entryAfter ["writeBoundary"] ''
    run ln -sf ${config.home.homeDirectory}/.nix/config/nvim ${config.xdg.configHome}/nvim;
  '';

  programs.bat.enable = true;
  programs.bat.config = {
    theme = "DarkNeon";
    style = "plain";
  };
  home.file.".clang-format".source = ln ../config/.clang-format;

  # pass
  programs.password-store.enable = true;
  programs.password-store.settings = { PASSWORD_STORE_DIR = "${config.xdg.dataHome}/password-store"; };
  home.sessionVariables = {
    AWS_VAULT_PASS_PASSWORD_STORE_DIR = "${config.xdg.dataHome}/password-store";
    DIRENV_LOG_FORMAT = "";  # quiet direnv
  };

  home.file.".ssh/config".source = ln ../config/ssh/config;
  home.file.".ssh/allowed_signers".source = ln ../config/ssh/allowed_signers;

  programs.difftastic.enable = true;
  programs.difftastic.options.background = "dark";
  programs.difftastic.options.color = "always";
  programs.git = {
    enable = true;
    settings = {
      core.pager = "${pkgs.less}/bin/less -XF";
    };
    includes = [
      { path = ../config/git/config; }
      { path = builtins.toString (builtins.fetchGit {
        url = "https://github.com/dandavison/delta";
        rev = "42da5adab68c46277e20757f7a1f3b68eb874b0e";
        # ref = "refs/tags/0.18.2";
      }) + "/themes.gitconfig"; }
    ];
    attributes = lib.splitString "\n" (builtins.readFile ../config/git/gitattributes);
  };
  xdg.configFile."git/hooks".source = ln ../config/git/hooks;
  programs.gh.enable = true;
  programs.gh.extensions = [ nur.gh-image pkgs.gh-stack ];

  xdg.dataFile."helm/plugins/helm-diff".source = "${pkgs.kubernetes-helmPlugins.helm-diff}/helm-diff";
  xdg.dataFile."helm/plugins/helm-secrets".source = "${pkgs.kubernetes-helmPlugins.helm-secrets}/helm-secrets";
  xdg.dataFile."helm/plugins/helm-git".source = "${pkgs.kubernetes-helmPlugins.helm-git}/helm-git";
  xdg.dataFile."helm/plugins/helm-s3".source = let helm-s3 =
    pkgs.kubernetes-helmPlugins.helm-s3.overrideAttrs( old: { ldflags = [ "-s" "-w" "-X main.version=${old.version}" ]; });
  in "${helm-s3}/helm-s3";

  programs.htop.enable = true;
  programs.htop.settings.highlight_basename = true;
  programs.htop.settings.hide_userland_threads = true;
  programs.htop.settings.show_program_path = false;
  programs.htop.settings.tree_view = false;
}
