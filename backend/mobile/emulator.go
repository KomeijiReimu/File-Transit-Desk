//go:build mobiletest

package mobile

import (
	"runtime"

	"github.com/mattn/go-sqlite3"
)

// These probes are only bound in the instrumentation AAR.
func Goroutines() int32 { return int32(runtime.NumGoroutine()) }

func EngineVersion() string {
	version, _, _ := sqlite3.Version()
	return version
}
