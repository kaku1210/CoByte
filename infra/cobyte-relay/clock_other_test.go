//go:build !windows

package main

import "time"

func benchmarkClock() func() time.Duration {
	start := time.Now()
	return func() time.Duration { return time.Since(start) }
}
