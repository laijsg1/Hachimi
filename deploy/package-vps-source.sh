set -euo pipefail
LC_ALL=C COPYFILE_DISABLE=1 tar -czf "$1" --exclude=node_modules --exclude=dist --exclude=target --exclude='.env*' --exclude='*.sqlite*' \
    --exclude='apps/web/ios' --exclude='xcuserdata' --exclude='.DS_Store' --exclude='._*' \
    --exclude='apps/desktop/src-tauri/gen' apps packages tools deploy docs package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json
