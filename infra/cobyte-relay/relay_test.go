package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"
)

const operatorToken = "test-operator-token-32-characters-only"

func routeToken() string {
	b := make([]byte, 32)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

type fixture struct {
	url    string
	relay  *relay
	log    *bytes.Buffer
	client *http.Client
}

func newFixture(t testing.TB) *fixture {
	r := newRelay(operatorToken)
	r.static = fstest.MapFS{"index.html": {Data: []byte("CoByte")}, "module.html": {Data: []byte("sandbox")}}
	var logs bytes.Buffer
	server := httptest.NewUnstartedServer(r)
	server.Config.ErrorLog = log.New(&logs, "", 0)
	server.Start()
	t.Cleanup(server.Close)
	client := server.Client()
	client.Timeout = 4 * time.Second
	return &fixture{server.URL, r, &logs, client}
}

type wireTap struct {
	net.Conn
	mu     sync.Mutex
	frames bytes.Buffer
}

func (w *wireTap) Read(p []byte) (int, error) {
	n, err := w.Conn.Read(p)
	w.mu.Lock()
	w.frames.Write(p[:n])
	w.mu.Unlock()
	return n, err
}
func (w *wireTap) Write(p []byte) (int, error) {
	n, err := w.Conn.Write(p)
	w.mu.Lock()
	w.frames.Write(p[:n])
	w.mu.Unlock()
	return n, err
}

func (f *fixture) host(t testing.TB, token string, capture bool, handle func(*http.Request, io.Writer)) (*yamux.Session, *wireTap) {
	t.Helper()
	h := make(http.Header)
	h.Set("Authorization", "Bearer "+operatorToken)
	digest := sha256.Sum256([]byte(token))
	route := base64.RawURLEncoding.EncodeToString(digest[:])
	h.Set("X-CoByte-Route", route)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(f.url, "http")+hostPath, &websocket.DialOptions{HTTPHeader: h})
	if err != nil {
		t.Fatal(err)
	}
	conn := websocket.NetConn(context.Background(), ws, websocket.MessageBinary)
	tap := &wireTap{Conn: conn}
	if capture {
		conn = tap
	}
	config := yamux.DefaultConfig()
	config.LogOutput = io.Discard
	session, err := yamux.Server(conn, config)
	if err != nil {
		ws.CloseNow()
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			stream, err := session.AcceptStream()
			if err != nil {
				return
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer stream.Close()
				req, err := http.ReadRequest(bufio.NewReader(stream))
				if err != nil {
					return
				}
				handle(req, stream)
			}()
		}
	}()
	t.Cleanup(func() { ws.CloseNow(); session.Close(); wg.Wait() })
	if _, err = session.Ping(); err != nil {
		t.Fatal(err)
	}
	return session, tap
}

func echo(req *http.Request, w io.Writer) {
	if req.Method != "POST" || req.Host != "remote-gateway" || req.Header.Get("Authorization") != "" ||
		req.Header.Get("X-Forwarded-For") != "" || req.Header.Get("Cookie") != "" {
		panic("unexpected tunnel headers")
	}
	fmt.Fprintf(w, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\nSet-Cookie: secret=private\r\n\r\n", req.ContentLength)
	io.Copy(w, req.Body)
}

func (f *fixture) request(token, path string, body []byte) (*http.Response, error) {
	req, err := http.NewRequest("POST", f.url+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Cookie", "private=must-not-forward")
	return f.client.Do(req)
}

func (f *fixture) exchange(t testing.TB, token string, body []byte) []byte {
	t.Helper()
	resp, err := f.request(token, exchangePath, body)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != 200 || resp.Header.Get("Set-Cookie") != "" {
		t.Fatalf("exchange: status %d, read %v", resp.StatusCode, err)
	}
	return b
}

func TestTunnelCarriesOnlyCiphertext(t *testing.T) {
	f := newFixture(t)
	token := routeToken()
	_, tap := f.host(t, token, true, echo)
	key := make([]byte, 32)
	rand.Read(key)
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		t.Fatal(err)
	}
	canary := []byte("COBYTE_CANARY_chat_and_media")
	input := sealed.Seal(nil, nil, canary, nil)
	output := f.exchange(t, token, input)
	plain, err := sealed.Open(nil, nil, output, nil)
	if err != nil || !bytes.Equal(plain, canary) {
		t.Fatal("ciphertext roundtrip failed")
	}
	tap.mu.Lock()
	defer tap.mu.Unlock()
	if !bytes.Contains(tap.frames.Bytes(), input) || bytes.Contains(tap.frames.Bytes(), canary) ||
		bytes.Contains(tap.frames.Bytes(), []byte(token)) || bytes.Contains(f.log.Bytes(), canary) {
		t.Fatal("tunnel privacy mismatch")
	}
}

func TestConcurrentFailuresPreserveHost(t *testing.T) {
	f := newFixture(t)
	token := routeToken()
	active := make(chan struct{})
	finish := make(chan struct{})
	f.host(t, token, false, func(req *http.Request, w io.Writer) {
		if req.URL.Path == eventsPath {
			fmt.Fprint(w, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\none\r\n")
			close(active)
			<-finish
			fmt.Fprint(w, "3\r\ntwo\r\n0\r\n\r\n")
			return
		}
		echo(req, w)
	})
	closed := false
	defer func() {
		if !closed {
			close(finish)
		}
	}()
	resp, err := f.request(token, eventsPath, []byte("sealed"))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	<-active
	const n = 120
	codes := make(chan int, n)
	for range n {
		go func() {
			res, err := f.request("incorrect", exchangePath, nil)
			if err != nil {
				codes <- 0
				return
			}
			res.Body.Close()
			codes <- res.StatusCode
		}()
	}
	limitedCount := 0
	for range n {
		switch <-codes {
		case 429:
			limitedCount++
		case 401:
		default:
			t.Fatal("unexpected refusal")
		}
	}
	if limitedCount != n-maxFailures+1 {
		t.Fatalf("got %d rate-limited requests", limitedCount)
	}
	if got := f.exchange(t, token, []byte("cipher")); string(got) != "cipher" {
		t.Fatal("valid route interrupted")
	}
	close(finish)
	closed = true
	got, err := io.ReadAll(resp.Body)
	if err != nil || string(got) != "onetwo" {
		t.Fatalf("existing stream interrupted: %v %q", err, got)
	}
}

func TestPairFailureCircuitAndHealth(t *testing.T) {
	f := newFixture(t)
	token := routeToken()
	seen := make(chan struct{}, maxFailures+1)
	f.host(t, token, false, func(req *http.Request, w io.Writer) {
		io.Copy(io.Discard, req.Body)
		seen <- struct{}{}
		fmt.Fprint(w, "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
	})
	for i := 1; i <= maxFailures+1; i++ {
		res, err := f.request(token, exchangePath, nil)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		want := 403
		if i >= maxFailures {
			want = 429
		}
		if res.StatusCode != want {
			t.Fatalf("attempt %d: %d", i, res.StatusCode)
		}
	}
	if len(seen) != maxFailures {
		t.Fatal("circuit forwarded a rejected request")
	}
	for _, tt := range []struct {
		path   string
		status int
		policy string
	}{
		{"/healthz", 200, appPolicy}, {"/", 200, appPolicy}, {"/module", 200, framePolicy}, {"/module.html", 200, framePolicy}, {"/remote/module", 404, appPolicy}, {"/.git/config", 404, appPolicy}, {"/?token=redacted", 400, appPolicy},
	} {
		res, err := f.client.Get(f.url + tt.path)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != tt.status || res.Header.Get("Content-Security-Policy") != tt.policy {
			t.Errorf("unexpected response for %s: %d", tt.path, res.StatusCode)
		}
		if tt.path == "/healthz" && res.Header.Get("X-CoByte-Relay-Impl") != "go" {
			t.Errorf("expected X-CoByte-Relay-Impl: go on /healthz, got %q", res.Header.Get("X-CoByte-Relay-Impl"))
		}
	}
}

func TestDisconnectedHostCanRegisterAgain(t *testing.T) {
	f := newFixture(t)
	token := routeToken()
	host, _ := f.host(t, token, false, echo)
	if err := host.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		f.relay.mu.Lock()
		gone := len(f.relay.hosts) == 0
		f.relay.mu.Unlock()
		if gone {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("route not removed")
		}
		time.Sleep(time.Millisecond)
	}
	f.host(t, token, false, echo)
	f.exchange(t, token, []byte("cipher"))
}

func BenchmarkRelayRoundTrip(b *testing.B) {
	f := newFixture(b)
	if url := os.Getenv("COBYTE_RELAY_BENCH_URL"); url != "" {
		ip, _, err := net.SplitHostPort(strings.TrimPrefix(url, "http://"))
		if err != nil || !net.ParseIP(ip).IsLoopback() {
			b.Fatal("external benchmark requires a loopback test server")
		}
		f.url = url
	}
	token := routeToken()
	f.host(b, token, false, echo)
	payload := make([]byte, 512)
	rand.Read(payload)
	timings := make([]time.Duration, 0, min(8192, b.N))
	b.SetBytes(int64(len(payload)))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		start := time.Now()
		if !bytes.Equal(f.exchange(b, token, payload), payload) {
			b.Fatal("payload mismatch")
		}
		if len(timings) < cap(timings) {
			timings = append(timings, time.Since(start))
		}
	}
	b.StopTimer()
	sort.Slice(timings, func(i, j int) bool { return timings[i] < timings[j] })
	b.ReportMetric(float64(timings[len(timings)/2].Microseconds()), "p50-us")
	b.ReportMetric(float64(timings[(len(timings)-1)*99/100].Microseconds()), "p99-us")
}

// Front and host share a monotonic clock while their payload crosses the real
// HTTP socket, relay, binary WebSocket and yamux stream in each direction.
func BenchmarkRelayHop(b *testing.B) {
	f := newFixture(b)
	token := routeToken()
	now := benchmarkClock()
	timestamps := make(chan time.Duration, 1)
	f.host(b, token, false, func(req *http.Request, w io.Writer) {
		body, err := io.ReadAll(req.Body)
		if err != nil {
			return
		}
		arrived := now()
		fmt.Fprintf(w, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n", len(body))
		_, _ = w.Write(body)
		timestamps <- arrived
	})
	body := make([]byte, 512)
	rand.Read(body)
	samples := make([]time.Duration, 0, min(16384, 2*b.N))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		start := now()
		got := f.exchange(b, token, body)
		done := now()
		arrived := <-timestamps
		if !bytes.Equal(got, body) {
			b.Fatal("payload mismatch")
		}
		if len(samples) < cap(samples) {
			samples = append(samples, arrived-start, done-arrived)
		}
	}
	b.StopTimer()
	sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
	b.ReportMetric(float64(samples[len(samples)/2].Microseconds()), "hop-p50-us")
	b.ReportMetric(float64(samples[(len(samples)-1)*99/100].Microseconds()), "hop-p99-us")
}
