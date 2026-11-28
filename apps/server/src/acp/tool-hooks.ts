export function toolHooksConfig(nodePath: string, gatePath: string) {
  const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'"
  return JSON.stringify({
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'exec ' + quote(nodePath) + ' ' + quote(gatePath) }] }] },
  }, null, 2) + '\n'
}
