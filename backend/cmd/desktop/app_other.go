//go:build !darwin || !cgo

package main

func runControlApp(open, quit func(), wait func() error) error {
	go open()
	return wait()
}
