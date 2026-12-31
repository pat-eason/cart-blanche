package main

import (
	"log"
	"math"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
)

// guard limits attempts per key (a client IP, an account) in fixed windows, with an optional global
// ceiling across all keys. State is in memory: it resets on restart and isn't shared between API instances.
type guard struct {
	mu        sync.Mutex
	window    time.Duration
	maxPerKey int
	maxGlobal int // 0 = no global ceiling
	keys      map[string]*bucket
	global    bucket
	nextSweep time.Time
}

type bucket struct {
	count int
	reset time.Time
}

func newGuard(window time.Duration, maxPerKey, maxGlobal int) *guard {
	return &guard{window: window, maxPerKey: maxPerKey, maxGlobal: maxGlobal, keys: map[string]*bucket{}}
}

// take counts an attempt against key, or reports how long until one is allowed. Checking and counting
// happen in one step so parallel requests can't all slip in under the limit. Refused attempts aren't
// counted, so hammering doesn't extend a lockout.
func (g *guard) take(key string) (ok bool, wait time.Duration) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	g.sweep(now)
	if !now.Before(g.global.reset) {
		g.global = bucket{reset: now.Add(g.window)}
	}
	if g.maxGlobal > 0 && g.global.count >= g.maxGlobal {
		return false, g.global.reset.Sub(now)
	}
	b := g.keys[key]
	if b == nil || !now.Before(b.reset) {
		b = &bucket{reset: now.Add(g.window)}
		g.keys[key] = b
	}
	if b.count >= g.maxPerKey {
		return false, b.reset.Sub(now)
	}
	b.count++
	g.global.count++
	return true, 0
}

// refund gives back one attempt, for guards that only limit failures. It doesn't clear earlier failures,
// so an attacker can't reset their count by signing in to an account of their own.
func (g *guard) refund(key string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if b := g.keys[key]; b != nil && b.count > 0 {
		b.count--
	}
	if g.global.count > 0 {
		g.global.count--
	}
}

// sweep drops expired keys, at most once a minute.
func (g *guard) sweep(now time.Time) {
	if now.Before(g.nextSweep) {
		return
	}
	g.nextSweep = now.Add(time.Minute)
	for k, b := range g.keys {
		if !now.Before(b.reset) {
			delete(g.keys, k)
		}
	}
}

// limited counts an attempt against g and, if it is over the limit, writes a 429 and returns true.
func (s *server) limited(w http.ResponseWriter, r *http.Request, g *guard, key, what string) bool {
	ok, wait := g.take(key)
	if ok {
		return false
	}
	log.Printf("rate limited: %s from %s", what, clientIP(r, s.proxyHops))
	secs := int(math.Ceil(wait.Seconds()))
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	in := "1 minute"
	if mins := (secs + 59) / 60; mins > 1 {
		in = strconv.Itoa(mins) + " minutes"
	}
	writeErr(w, apiErr{http.StatusTooManyRequests, "too many attempts, try again in " + in})
	return true
}

// ipKey is the rate-limit key for the caller. IPv6 clients are grouped by /64, since one client usually
// controls a whole /64 and could otherwise use a new address for every attempt.
func (s *server) ipKey(r *http.Request) string {
	ip := clientIP(r, s.proxyHops)
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return ip
	}
	a = a.Unmap().WithZone("")
	if a.Is6() {
		if p, err := a.Prefix(64); err == nil {
			return p.String()
		}
	}
	return a.String()
}

// accountKey is the rate-limit key for an email. Hashed so oversized input can't bloat the map.
func accountKey(email string) string {
	return hashToken(strings.ToLower(strings.TrimSpace(email)))
}

// clientIP returns the caller's address. hops is the number of trusted reverse proxies in front of
// the API; X-Forwarded-For is only believed when hops > 0, and only for the entries those proxies added.
func clientIP(r *http.Request, hops int) string {
	remote, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		remote = r.RemoteAddr
	}
	if hops <= 0 {
		return remote
	}
	var chain []string
	for _, p := range strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",") {
		if p = strings.TrimSpace(p); p != "" {
			chain = append(chain, p)
		}
	}
	chain = append(chain, remote)
	idx := len(chain) - 1 - hops
	if idx < 0 {
		return remote
	}
	return chain[idx]
}
