package host

import (
	"net"
	"net/netip"
	"runtime"
	"strings"
)

type lanIP struct {
	name string
	ip   netip.Addr
}

// UDP connect performs a local route lookup without sending any packets. Use
// private destinations only; a VPN may own the public default route.
func lanHost() string {
	routes := make(map[netip.Addr]int)
	for _, dest := range []string{"192.168.1.1", "10.0.0.1", "172.16.0.1"} {
		conn, err := net.DialUDP("udp4", nil, &net.UDPAddr{IP: net.ParseIP(dest), Port: 80})
		if err == nil {
			ip := conn.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap()
			_ = conn.Close()
			if ip.IsPrivate() {
				routes[ip]++
			}
		}
	}
	var candidates []lanIP
	interfaces, _ := net.Interfaces()
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&(net.FlagPointToPoint|net.FlagLoopback) != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, addr := range addrs {
			if prefix, err := netip.ParsePrefix(addr.String()); err == nil {
				candidates = append(candidates, lanIP{iface.Name, prefix.Addr().Unmap()})
			}
		}
	}
	// Some Android versions hide all interface metadata from applications.
	if runtime.GOOS == "android" && len(interfaces) == 0 {
		for ip := range routes {
			candidates = append(candidates, lanIP{ip: ip})
		}
	}
	return chooseLAN(candidates, routes)
}

func chooseLAN(candidates []lanIP, routes map[netip.Addr]int) string {
	var best netip.Addr
	bestScore := -1
next:
	for _, candidate := range candidates {
		ip := candidate.ip
		if !ip.IsPrivate() || ip.Zone() != "" {
			continue
		}
		name := strings.ToLower(candidate.name)
		for _, prefix := range []string{"tun", "utun", "tap", "wg", "tailscale", "zt", "ppp", "vpn", "docker", "br-", "bridge", "virbr", "veth", "vmnet", "vboxnet", "vethernet", "rmnet", "pdp_ip", "awdl", "llw"} {
			if strings.HasPrefix(name, prefix) {
				continue next
			}
		}
		for _, part := range []string{"virtual", "vpn", "wireguard", "vmware", "hyper-v", "zerotier"} {
			if strings.Contains(name, part) {
				continue next
			}
		}
		score := routes[ip]
		if ip.Is4() {
			score += 8
		}
		if strings.HasPrefix(name, "en") || strings.HasPrefix(name, "eth") || strings.HasPrefix(name, "wl") || strings.HasPrefix(name, "wi-fi") {
			score += 4
		}
		if score > bestScore || score == bestScore && ip.Less(best) {
			best, bestScore = ip, score
		}
	}
	if !best.IsValid() {
		return "127.0.0.1"
	}
	return best.String()
}
