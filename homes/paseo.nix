# Paseo: pi from the phone or a browser, over Tailscale.
# Once: `paseo daemon set-password`, then `systemctl --user restart paseo`, which also loads
# the Pi (live) plugin; a running daemon only reloads it once it has loaded it.
{ config, pkgs, lib, ... }:

let
  paseo = pkgs.llm-agents.paseo;
  port = "6767";
  configFile = "${config.home.homeDirectory}/.paseo/config.json";
  # A fixed path, so the daemon's config entry stays put as the code changes.
  piLive = "${config.xdg.dataHome}/paseo/plugins/pi-live";
  # Localhost, plus the Tailscale address once Tailscale is up, looked up to keep it out of this repo.
  start = pkgs.writeShellScript "paseo-daemon" ''
    listen=127.0.0.1:${port}
    # Without a password, anyone on the tailnet could run agents as this user.
    if ${lib.getExe pkgs.jq} -e '.daemon.auth.password' ${configFile} >/dev/null 2>&1; then
      for _ in {1..60}; do
        ip=$(tailscale ip -4 2>/dev/null) && break
        sleep 2
      done
      listen+=''${ip:+,$ip:${port}}
    fi
    export PASEO_LISTEN=$listen
    exec ${lib.getExe paseo} daemon run
  '';
in
{
  home.packages = [ paseo ];

  # Pi (live): the pi running in a terminal, joined after /rc there (homes/pi.nix).
  xdg.dataFile."paseo/plugins/pi-live" = {
    source = ../config/paseo/pi-live;
    onChange = ''
      if ${pkgs.systemd}/bin/systemctl --user -q is-active paseo; then
        ${lib.getExe paseo} plugin reload pi-live || true
      fi
    '';
  };

  systemd.user.services.paseo = {
    Unit = {
      Description = "Paseo daemon";
      # A restart stops every agent, and the jobs they run in the background.
      X-RestartIfChanged = false;
    };
    Service = {
      ExecStart = start;
      Restart = "on-failure";
    };
    Install.WantedBy = [ "default.target" ];
  };

  # Merged into the config on each switch, keeping the password and app settings.
  home.activation.paseoSettings = lib.hm.dag.entryBetween [ "reloadSystemd" ] [ "linkGeneration" ] (
    lib.hm.generators.mkImpureConfigMerger {
      inherit pkgs;
      format = "json";
      empty = "{}";
      mode = "600";
      path = configFile;
      jqOperation = "$dynamic * $static";
      staticSettings = (pkgs.formats.json { }).generate "paseo-config.json" {
        daemon = {
          relay.enabled = false;
          hostnames = [ "blackbox" ];
        };
        features.webUi.enabled = true;
        # Plugins run unsandboxed in the daemon; this is the only one.
        pluginsEnabled = true;
        plugins.pi-live = { source = "directory"; path = piLive; enabled = true; };
        agents = {
          # Releasing an idle pi would stop its background jobs, such as a training run.
          idleRuntimeCleanup = false;
          # Only pi: titles and commit messages would otherwise go through Claude.
          providers = lib.genAttrs [ "claude" "codex" "copilot" "opencode" "antigravity" "muse" ] (_: { enabled = false; });
          metadataGeneration.providers = [
            { provider = "pi"; model = "deepseek/deepseek-flash"; thinkingOptionId = "low"; }
          ];
        };
      };
    }
  );
}
