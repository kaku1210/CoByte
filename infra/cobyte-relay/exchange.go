package main

import (
	"bufio"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"sync"
	"time"
)

var buffers = sync.Pool{New: func() any { return new([32 << 10]byte) }}

// One fixed HTTP envelope per stream. Never forward cookies, original headers,
// query strings, redirects, credentials, or a caller-selected destination.
func proxyExchange(w http.ResponseWriter, req *http.Request, stream net.Conn, rejected func() bool) {
	stream.SetDeadline(time.Now().Add(20 * time.Second))
	buffer := buffers.Get().(*[32 << 10]byte)
	defer buffers.Put(buffer)
	if _, err := fmt.Fprintf(stream, "POST %s HTTP/1.1\r\nHost: remote-gateway\r\nContent-Type: application/octet-stream\r\nContent-Length: %d\r\nConnection: close\r\n\r\n", req.URL.Path, req.ContentLength); err != nil {
		w.WriteHeader(502)
		return
	}
	if req.ContentLength > 0 {
		n, err := io.CopyBuffer(stream, io.LimitReader(req.Body, req.ContentLength), buffer[:])
		if err != nil || n != req.ContentLength {
			w.WriteHeader(400)
			return
		}
	}
	limitedHeaders := &io.LimitedReader{R: stream, N: 16 << 10}
	resp, err := http.ReadResponse(bufio.NewReader(limitedHeaders), req)
	if err != nil {
		w.WriteHeader(502)
		return
	}
	// Closing a server-side response body can try to drain it. Bound that work to
	// the isolated stream by closing the stream first; never drain an abandoned SSE.
	defer func() { stream.SetDeadline(time.Now()); stream.Close(); resp.Body.Close() }()
	limitedHeaders.N = math.MaxInt64
	if resp.StatusCode == 401 || resp.StatusCode == 403 {
		if rejected() {
			limited(w)
			return
		}
		w.WriteHeader(resp.StatusCode)
		return
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 600 || (resp.StatusCode >= 300 && resp.StatusCode < 400) {
		w.WriteHeader(502)
		return
	}
	isStream := req.URL.Path == eventsPath && resp.StatusCode == 200
	if !isStream && resp.ContentLength > maxRequestBytes {
		w.WriteHeader(502)
		return
	}
	if isStream {
		w.Header().Set("Content-Type", "text/event-stream")
	} else {
		w.Header().Set("Content-Type", "application/octet-stream")
	}
	ctl := http.NewResponseController(w)
	if isStream {
		stream.SetDeadline(time.Time{})
		ctl.SetWriteDeadline(time.Now().Add(15 * time.Second))
	}
	w.WriteHeader(resp.StatusCode)
	if isStream {
		if err := ctl.Flush(); err != nil {
			return
		}
		ctl.SetWriteDeadline(time.Time{})
	}
	var size int
	for {
		n, err := resp.Body.Read(buffer[:])
		if n > 0 {
			if !isStream {
				size += n
				if size > maxRequestBytes {
					panic(http.ErrAbortHandler)
				}
			}
			ctl.SetWriteDeadline(time.Now().Add(15 * time.Second))
			if _, writeErr := w.Write(buffer[:n]); writeErr != nil {
				return
			}
			if isStream {
				if ctl.Flush() != nil {
					return
				}
				ctl.SetWriteDeadline(time.Time{})
			}
		}
		if err == io.EOF {
			return
		}
		if err != nil {
			panic(http.ErrAbortHandler)
		}
	}
}
