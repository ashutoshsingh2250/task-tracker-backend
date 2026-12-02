import { BlockList } from 'node:net';

/** Where Caddy can connect from: the compose network (private ranges), or loopback in development and tests. */
const PROXY_NETWORKS = new BlockList();
PROXY_NETWORKS.addSubnet('127.0.0.0', 8, 'ipv4');
PROXY_NETWORKS.addSubnet('10.0.0.0', 8, 'ipv4');
PROXY_NETWORKS.addSubnet('172.16.0.0', 12, 'ipv4');
PROXY_NETWORKS.addSubnet('192.168.0.0', 16, 'ipv4');
PROXY_NETWORKS.addSubnet('169.254.0.0', 16, 'ipv4');
PROXY_NETWORKS.addAddress('::1', 'ipv6');
PROXY_NETWORKS.addSubnet('fc00::', 7, 'ipv6');
PROXY_NETWORKS.addSubnet('fe80::', 10, 'ipv6');

const IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

export function isProxyAddress(address: string): boolean {
  const mapped = IPV4_MAPPED.exec(address);
  if (mapped) {
    return PROXY_NETWORKS.check(mapped[1], 'ipv4');
  }
  return PROXY_NETWORKS.check(address, address.includes(':') ? 'ipv6' : 'ipv4');
}

/**
 * Express "trust proxy" function. Hop 0 is the socket peer: it is trusted only when it is a proxy address,
 * and no hop beyond it is. request.ip is then the last X-Forwarded-For entry, the one the proxy added.
 * Entries a client sends before it are ignored, and a client that connects directly is its own address.
 */
export function trustProxyHop(address: string, hop: number): boolean {
  return hop === 0 && isProxyAddress(address);
}
