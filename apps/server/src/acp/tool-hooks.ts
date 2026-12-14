export function toolHooksConfigFromCommand(command: string) {
  return JSON.stringify({
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }] },
  }, null, 2) + '\n'
}

export function toolHooksConfig(nodePath: string, gatePath: string) {
  const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'"
  return toolHooksConfigFromCommand('exec ' + quote(nodePath) + ' ' + quote(gatePath))
}
