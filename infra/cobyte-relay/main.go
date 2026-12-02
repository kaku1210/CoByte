// Command cobyte-relay forwards opaque remote requests to explicitly registered hosts.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"time"
)

const appPolicy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; connect-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'"
const framePolicy = "default-src 'none'; script-src 'self' blob:; style-src 'self'; connect-src 'none'; img-src blob:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts"

func main() {
	addr := flag.String("listen", "127.0.0.1:8787", "loopback listen address behind a TLS reverse proxy")
	staticDir := flag.String("static-dir", "", "optional built remote PWA directory")
	proxy := flag.Bool("trust-loopback-proxy", false, "use the last X-Forwarded-For address appended by a loopback reverse proxy")
	flag.Parse()
	if err := serve(*addr, *staticDir, *proxy); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func serve(addr, staticDir string, proxy bool) error {
	ip, _, err := net.SplitHostPort(addr)
	if err != nil || !net.ParseIP(ip).IsLoopback() {
		return errors.New("listen address must be a loopback IP address; terminate TLS at the reverse proxy")
	}
	token := os.Getenv("COBYTE_RELAY_HOST_TOKEN")
	if len(token) < 32 || len(token) > 256 {
		return errors.New("set COBYTE_RELAY_HOST_TOKEN to a private random token of 32 to 256 bytes")
	}
	r := newRelay(token)
	r.trustLoopbackProxy = proxy
	if staticDir != "" {
		root, err := os.OpenRoot(staticDir)
		if err != nil {
			return errors.New("cannot open static directory")
		}
		defer root.Close()
		r.static = root.FS()
	}
	server := &http.Server{Addr: addr, Handler: r, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second,
		IdleTimeout: 45 * time.Second, MaxHeaderBytes: 8 << 10, ErrorLog: log.New(io.Discard, "", 0)}
	return server.ListenAndServe()
}
