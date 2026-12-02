package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"io"
	"io/fs"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"
)

const (
	hostPath            = "/v1/host/connect"
	exchangePath        = "/v1/remote/exchange"
	eventsPath          = "/v1/remote/events"
	maxRequestBytes     = 2 << 20
	maxHosts            = 32
	maxStreamsPerHost   = 32
	maxStreamsPerPeer   = 8
	maxStreamsPerDevice = 6
	maxFailures         = 8
	maxOffenders        = 4096
)

type registration struct {
	session *yamux.Session
	active  int
}
type failureWindow struct {
	count int
	end   time.Time
}

type relay struct {
	secret             [32]byte
	static             fs.FS
	trustLoopbackProxy bool
	mu                 sync.Mutex
	hosts              map[string]*registration
	peers              map[string]int
	devices            map[string]int
	failures           map[string]failureWindow
	nextSweep          time.Time
}

func newRelay(secret string) *relay {
	return &relay{secret: sha256.Sum256([]byte(secret)), hosts: make(map[string]*registration), peers: make(map[string]int),
		devices: make(map[string]int), failures: make(map[string]failureWindow)}
}

func (r *relay) peer(req *http.Request) string {
	peer, _, _ := net.SplitHostPort(req.RemoteAddr)
	if r.trustLoopbackProxy && net.ParseIP(peer).IsLoopback() {
		hops := strings.Split(req.Header.Get("X-Forwarded-For"), ",")
		if ip := net.ParseIP(strings.TrimSpace(hops[len(hops)-1])); ip != nil {
			return ip.String()
		}
	}
	return peer
}

func bearer(req *http.Request) string {
	t, ok := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	if !ok || len(t) > 256 {
		return ""
	}
	return t
}

func limited(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "60")
	w.WriteHeader(http.StatusTooManyRequests)
}

// A fixed-size table bounds memory even when unauthenticated addresses rotate.
func (r *relay) denied(key string, record bool) bool {
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	if !now.Before(r.nextSweep) {
		for k, v := range r.failures {
			if !now.Before(v.end) {
				delete(r.failures, k)
			}
		}
		r.nextSweep = now.Add(time.Minute)
	}
	entry := r.failures[key]
	if !now.Before(entry.end) {
		if !record {
			return false
		}
		if entry.count == 0 && len(r.failures) >= maxOffenders {
			return true
		}
		entry = failureWindow{end: now.Add(time.Minute)}
	}
	if record && entry.count < maxFailures {
		entry.count++
		r.failures[key] = entry
	}
	return entry.count >= maxFailures
}

func (r *relay) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", appPolicy)
	if req.URL.RawPath != "" || req.URL.RawQuery != "" || req.URL.ForceQuery {
		w.WriteHeader(400)
		return
	}
	peer := r.peer(req)
	switch req.URL.Path {
	case "/healthz":
		if req.Method != "GET" {
			w.WriteHeader(405)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("X-CoByte-Relay-Impl", "go")
		io.WriteString(w, "ok\n")
	case hostPath:
		r.register(w, req, peer)
	case exchangePath, eventsPath:
		r.forward(w, req, peer)
	default:
		if req.Method != "GET" && req.Method != "HEAD" {
			w.WriteHeader(405)
			return
		}
		if r.static == nil {
			w.WriteHeader(404)
			return
		}
		name := strings.TrimPrefix(req.URL.Path, "/")
		if name == "" {
			name = "index.html"
		} else if name == "module" {
			name = "module.html"
		}
		if !fs.ValidPath(name) || strings.ContainsAny(name, "\\:") {
			w.WriteHeader(404)
			return
		}
		for _, part := range strings.Split(name, "/") {
			if strings.HasPrefix(part, ".") {
				w.WriteHeader(404)
				return
			}
		}
		file, err := r.static.Open(name)
		if err != nil {
			w.WriteHeader(404)
			return
		}
		defer file.Close()
		info, err := file.Stat()
		seeker, ok := file.(io.ReadSeeker)
		if err != nil || !info.Mode().IsRegular() || !ok {
			w.WriteHeader(404)
			return
		}
		if name == "module.html" {
			w.Header().Set("Content-Security-Policy", framePolicy)
		}
		http.ServeContent(w, req, name, info.ModTime(), seeker)
	}
}

func (r *relay) unauthorized(w http.ResponseWriter, peer string) {
	if r.denied(peer, true) {
		limited(w)
		return
	}
	w.WriteHeader(401)
}

func (r *relay) register(w http.ResponseWriter, req *http.Request, peer string) {
	if req.Method != "GET" {
		w.WriteHeader(405)
		return
	}
	digest := sha256.Sum256([]byte(bearer(req)))
	if subtle.ConstantTimeCompare(digest[:], r.secret[:]) != 1 {
		r.unauthorized(w, peer)
		return
	}
	route := req.Header.Get("X-CoByte-Route")
	key, err := base64.RawURLEncoding.Strict().DecodeString(route)
	if err != nil || len(key) != sha256.Size || len(route) != 43 || req.Header.Get("Origin") != "" {
		w.WriteHeader(400)
		return
	}
	host := new(registration)
	r.mu.Lock()
	if r.hosts[route] != nil {
		r.mu.Unlock()
		w.WriteHeader(409)
		return
	}
	if len(r.hosts) >= maxHosts {
		r.mu.Unlock()
		limited(w)
		return
	}
	r.hosts[route] = host
	r.mu.Unlock()
	defer func() { r.mu.Lock(); delete(r.hosts, route); r.mu.Unlock() }()

	ws, err := websocket.Accept(w, req, nil)
	if err != nil {
		return
	}
	defer ws.CloseNow()
	conn := websocket.NetConn(req.Context(), ws, websocket.MessageBinary)
	config := yamux.DefaultConfig()
	config.LogOutput = io.Discard
	config.KeepAliveInterval = 30 * time.Second
	config.StreamOpenTimeout = 10 * time.Second
	config.StreamCloseTimeout = 5 * time.Second
	session, err := yamux.Client(conn, config)
	if err != nil {
		return
	}
	defer session.Close()
	r.mu.Lock()
	host.session = session
	r.mu.Unlock()
	<-session.CloseChan()
}

func decrement(counts map[string]int, key string) {
	if counts[key] <= 1 {
		delete(counts, key)
	} else {
		counts[key]--
	}
}

func (r *relay) forward(w http.ResponseWriter, req *http.Request, peer string) {
	if req.Method != "POST" {
		w.WriteHeader(405)
		return
	}
	if req.ContentLength < 0 || req.ContentLength > maxRequestBytes {
		w.WriteHeader(413)
		return
	}
	token := bearer(req)
	digest := sha256.Sum256([]byte(token))
	route := base64.RawURLEncoding.EncodeToString(digest[:])
	r.mu.Lock()
	host := r.hosts[route]
	if host == nil || host.session == nil || token == "" {
		r.mu.Unlock()
		r.unauthorized(w, peer)
		return
	}
	// A caller-supplied pseudonym only narrows the cap. The independent per-IP and
	// per-host quotas still apply to clients rotating or omitting this hint.
	device := req.Header.Get("X-CoByte-Device")
	if len(device) > 96 {
		r.mu.Unlock()
		w.WriteHeader(400)
		return
	}
	if device == "" {
		device = peer
	}
	device = route + "|" + device
	if host.active >= maxStreamsPerHost || r.peers[peer] >= maxStreamsPerPeer || r.devices[device] >= maxStreamsPerDevice {
		r.mu.Unlock()
		limited(w)
		return
	}
	host.active++
	r.peers[peer]++
	r.devices[device]++
	session := host.session
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		host.active--
		decrement(r.peers, peer)
		decrement(r.devices, device)
		r.mu.Unlock()
	}()
	// Invalid route guesses cannot poison a valid route's failure window on a shared IP.
	failureKey := peer + "|" + route
	if r.denied(failureKey, false) {
		limited(w)
		return
	}
	stream, err := session.OpenStream()
	if err != nil {
		w.WriteHeader(502)
		return
	}
	defer stream.Close()
	stop := context.AfterFunc(req.Context(), func() { stream.SetDeadline(time.Now()); stream.Close() })
	defer stop()
	proxyExchange(w, req, stream, func() bool { return r.denied(failureKey, true) })
}
