# Shared environment for FTD sandbox development scripts (sourced by scripts/*.sh).
# Keeps every tool cache inside the repo so nothing is written to the home directory,
# and puts a corepack-backed `pnpm` on PATH for turbo.
export FTD_ROOT=/home/z/my-project
export XDG_DATA_HOME=$FTD_ROOT/.ftd/xdg/data
export XDG_CACHE_HOME=$FTD_ROOT/.ftd/xdg/cache
export XDG_STATE_HOME=$FTD_ROOT/.ftd/xdg/state
export XDG_CONFIG_HOME=$FTD_ROOT/.ftd/xdg/config
export COREPACK_HOME=$FTD_ROOT/.ftd/xdg/corepack
export WRANGLER_SEND_METRICS=false
export CI=true
mkdir -p "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$XDG_CONFIG_HOME" "$COREPACK_HOME"

# turbo requires a `pnpm` executable on PATH; forward it to corepack instead of a global install.
export PATH="$FTD_ROOT/.ftd/bin:$PATH"
if [ ! -x "$FTD_ROOT/.ftd/bin/pnpm" ]; then
  mkdir -p "$FTD_ROOT/.ftd/bin"
  printf '#!/usr/bin/env bash\nexec corepack pnpm "$@"\n' > "$FTD_ROOT/.ftd/bin/pnpm"
  chmod +x "$FTD_ROOT/.ftd/bin/pnpm"
fi

# Local dev secrets: the sandbox can drop untracked files between sessions, so
# recreate apps/api/.dev.vars with fresh random keys when it is missing.
# Values are written straight to the file (chmod 600) and never printed.
# Local-only: the dashboard admin key is whatever this file last generated.
DEV_VARS="$FTD_ROOT/apps/api/.dev.vars"
if [ ! -s "$DEV_VARS" ]; then
  umask 177
  {
    printf 'FTD_MASTER_KEY=%s\n' "$(openssl rand -base64 32)"
    printf 'FTD_ADMIN_KEY=%s\n' "$(openssl rand -hex 32)"
  } > "$DEV_VARS"
  umask 022
fi
