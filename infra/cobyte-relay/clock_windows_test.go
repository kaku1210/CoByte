package main

import (
	"syscall"
	"time"
	"unsafe"
)

// On Windows the Go wall clock can quantize multiple sub-millisecond tunnel
// operations to the same tick. QPC measures both endpoints on one monotonic clock.
func benchmarkClock() func() time.Duration {
	kernel := syscall.NewLazyDLL("kernel32.dll")
	query := kernel.NewProc("QueryPerformanceCounter")
	var frequency int64
	ok, _, err := kernel.NewProc("QueryPerformanceFrequency").Call(uintptr(unsafe.Pointer(&frequency)))
	if ok == 0 || frequency <= 0 {
		panic(err)
	}
	counter := func() int64 {
		var ticks int64
		ok, _, err := query.Call(uintptr(unsafe.Pointer(&ticks)))
		if ok == 0 {
			panic(err)
		}
		return ticks
	}
	start := counter()
	return func() time.Duration {
		return time.Duration(float64(counter()-start) * float64(time.Second) / float64(frequency))
	}
}
