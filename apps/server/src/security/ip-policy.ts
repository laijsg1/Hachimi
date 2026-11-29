import { BlockList, isIP } from 'node:net'

const reservedIPv4 = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) reservedIPv4.addSubnet(address, prefix)

const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')

const reservedIPv6 = new BlockList()
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) reservedIPv6.addSubnet(address, prefix, 'ipv6')

const fakeIp = new BlockList()
fakeIp.addSubnet('198.18.0.0', 15)

export function isFakeIp(address: string) {
  return isIP(address) === 4 && fakeIp.check(address)
}

export function isPublicAddress(address: string) {
  const family = isIP(address)
  if (family === 4) return !reservedIPv4.check(address)
  return family === 6 && !address.includes('%') && globalIPv6.check(address, 'ipv6') && !reservedIPv6.check(address, 'ipv6')
}
