# Log in once with `pi auth login deepseek --api-key`.
{ config, pkgs, lib, ... }:

let
  piDir = config.programs.pi-coding-agent.configDir;
  piSubagent = "${config.programs.pi-coding-agent.package}/libexec/pi/examples/extensions/subagent";
  # Sample agents pin Claude models; inherit the session's instead, scout on Flash.
  piAgents = pkgs.runCommandLocal "pi-agents" { } ''
    mkdir $out
    for f in ${piSubagent}/agents/*.md; do
      sed '/^model:/d' "$f" > "$out/''${f##*/}"
    done
    sed -i '/^name: scout$/a model: deepseek/deepseek-flash:low' $out/scout.md
    grep -q '^model: deepseek/' $out/scout.md
  '';
in
{
  programs.pi-coding-agent = {
    enable = true;
    package = pkgs.llm-agents.pi;
    mutableSettings = true;
    settings = {
      defaultProvider = "deepseek";
      defaultModel = "deepseek-flash";
      defaultThinkingLevel = "high"; # Flash has no "medium", pi's default
      enabledModels = [ "deepseek/*" ];
      notices.cacheMisses = true;
      # Compact at 400k of the 1M window.
      compaction.modelOverrides = lib.genAttrs [ "deepseek/deepseek-flash" "deepseek/deepseek-v4-pro" ]
        (_: { reserveTokens = 1000000 - 400000; });
      # Upgrade with `pi update --extensions`.
      packages = [
        "npm:@czottmann/pi-automode" # auto mode
        "npm:@hitori-chan/pi-autocompact" # /autocompact
        "npm:pi-btw" # /btw
        "npm:pi-context-view" # /context
        "npm:@nicknisi/secondlook" # /review
        "npm:pi-background" # bg_run; bash past 2 min moves to background
        "npm:@narumitw/pi-usage" # /usage: the current provider's balance or quota
        "npm:@juicesharp/rpiv-todo" # task list above the input box; /todos
        "npm:pi-web-access" # web_search, fetch_content
      ];
    };
    # ctrl+p/ctrl+n move up and down, alt+p/alt+n jump between my prompts (in pickers, they
    # take over what ctrl+p/ctrl+n did); no model cycling (/model instead).
    keybindings = {
      "tui.editor.cursorUp" = [ "up" "ctrl+p" ];
      "tui.editor.cursorDown" = [ "down" "ctrl+n" ];
      "tui.select.up" = [ "up" "ctrl+p" ];
      "tui.select.down" = [ "down" "ctrl+n" ];
      "app.model.cycleForward" = [ ];
      "app.model.cycleBackward" = [ ];
      "app.session.togglePath" = "alt+p";
      "app.session.toggleNamedFilter" = "alt+n";
      "app.models.toggleProvider" = "alt+p";
      "tui.altScreen.previousPrompt" = [ "ctrl+shift+up" "alt+p" ];
      "tui.altScreen.nextPrompt" = [ "ctrl+shift+down" "alt+n" ];
    };
  };
  # Footer ported from the Claude statusline.
  home.file."${piDir}/extensions/statusline".source = ../config/pi/statusline;
  # /rc: the session, live in Paseo (homes/paseo.nix).
  home.file."${piDir}/extensions/rc".source = ../config/pi/rc;
  # alt+p/alt+n stop at what I typed: my messages, /skill: and ! commands.
  home.file."${piDir}/extensions/prompt-jump".source = ../config/pi/prompt-jump;
  # Bundled subagent extension, agents and prompts.
  home.file."${piDir}/extensions/subagent".source = piSubagent;
  home.file."${piDir}/prompts" = { source = "${piSubagent}/prompts"; recursive = true; };
  home.file."${piDir}/agents" = { source = piAgents; recursive = true; };
  # /btw threads load no extensions otherwise, skipping auto mode.
  home.file."${piDir}/btw.json".text = builtins.toJSON {
    extensions = [ "npm:@czottmann/pi-automode" ];
  };
  home.file."${piDir}/extensions/pi-automode/config.json".text = builtins.toJSON {
    autoMode = {
      classifierModel = "deepseek/deepseek-flash";
      classifierReasoningLevel = "low";
      fastClassifierMaxTokens = 2048;
      allowInsideWorkingDirectory = true;
    };
    # A model-chosen cwd or repo-supplied agents need a human yes.
    permissions.ask = [
      ''subagent(*"cwd":*)''
      ''subagent(*"agentScope":"project"*)''
      ''subagent(*"agentScope":"both"*)''
    ];
    # The task list only touches the session; no classifier call per update.
    permissions.allow = [ "todo" ];
  };
  # Search: free Exa, then DeepSeek's paid API, then DuckDuckGo (can bot-block the IP).
  xdg.configFile."pi/web-search.json".text = builtins.toJSON {
    searchRouting = {
      providers = [ "exa" "deepseek" "duckduckgo" ];
      fallbackOn = [ "quota" "transient" "network" "invalid-response" "empty" ];
    };
    deepseekApiKey = "!${lib.getExe pkgs.jq} -r .deepseek.key ${piDir}/auth.json";
    # Only `web_enable` until the model needs the web tools.
    toolExposure = "deferred";
  };
  # Auto mode's hard-deny list only parses `bash`; apply it to bg_run, failing closed.
  home.file."${piDir}/extensions/bg-run-hard-deny/index.ts".text = ''
    import { resolve } from "node:path";

    const hardDeny = "${piDir}/npm/node_modules/@czottmann/pi-automode/extensions/auto-mode/hard-deny.ts";

    export default function (pi) {
      pi.on("tool_call", async (event, ctx) => {
        if (event.toolName !== "bg_run") return;
        const { command, cwd } = event.input;
        // A relative cwd runs from the session's folder through another bash, else from pi's own.
        const dirs = cwd === undefined ? [ctx.cwd] : [...new Set([resolve(ctx.cwd, cwd), resolve(cwd)])];
        let reason;
        try {
          const { deterministicHardDeny } = await import(hardDeny);
          for (const dir of dirs) reason ||= deterministicHardDeny("bash", { command }, dir);
        } catch (err) {
          reason = "hard-deny check unavailable: " + err;
        }
        if (reason) return { block: true, reason: "bg_run: " + reason };
      });
    }
  '';
}
