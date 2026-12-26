//go:build !darwin || !cgo || !macos_smoke

package main

import "log"

func main() {
	if err := run(); err != nil {
		reportStartupFailure()
		log.Fatal(err)
	}
}
