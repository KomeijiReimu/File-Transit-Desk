/** 只判断地址本身，不推断其他设备能否访问。URL 会规范化 IPv4 和 IPv6 的不同写法。 */
export function isLoopbackAddress(address: string): boolean {
  if (!address) return false
  try {
    const { protocol, hostname } = new URL(address)
    if (protocol !== 'http:' && protocol !== 'https:') return false
    return /(?:^|\.)localhost\.?$/.test(hostname) || /^127(?:\.\d{1,3}){3}$/.test(hostname)
      || hostname === '[::1]' || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(hostname)
  } catch {
    return false
  }
}
