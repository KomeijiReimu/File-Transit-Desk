//go:build !windows && (!darwin || !cgo)

package main

func (*control) newControlWindow(root string) (func(func() (string, error), bool) error, func()) {
	return newBrowserControlWindow(root)
}
