//go:build !windows

package main

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"strings"
)

func newBrowserControlWindow(_ string) (func(func() (string, error), bool) error, func()) {
	return func(launch func() (string, error), _ bool) error {
		url, err := launch()
		if err != nil {
			return err
		}
		return openUI(url)
	}, func() {}
}

func openUI(url string) error {
	if runtime.GOOS == "darwin" {
		return exec.Command("/usr/bin/open", url).Run()
	}
	return exec.Command("xdg-open", url).Run()
}

func pickNative(ctx context.Context, kind string) (string, error) {
	var cmd *exec.Cmd
	if runtime.GOOS == "darwin" {
		choice := "file"
		if kind == "directory" {
			choice = "folder"
		}
		cmd = exec.CommandContext(ctx, "/usr/bin/osascript", "-e", "try", "-e", "POSIX path of (choose "+choice+")", "-e", "on error number -128", "-e", `return ""`, "-e", "end try")
	} else if bin, err := exec.LookPath("zenity"); err == nil {
		cmd = exec.CommandContext(ctx, bin, "--file-selection")
		if kind == "directory" {
			cmd.Args = append(cmd.Args, "--directory")
		}
	} else {
		option := "--getopenfilename"
		if kind == "directory" {
			option = "--getexistingdirectory"
		}
		cmd = exec.CommandContext(ctx, "kdialog", option)
	}
	output, err := cmd.Output()
	var failure *exec.ExitError
	if errors.As(err, &failure) && failure.ExitCode() == 1 && len(failure.Stderr) == 0 {
		return "", nil
	}
	return strings.TrimSuffix(string(output), "\n"), err
}

func startTray(reopen func(), quit func()) func() { return func() {} }
func autostartEnabled() bool                      { return false }
func autostart(bool) error                        { return errors.New("请使用系统的登录项设置。") }
func contextMenuEnabled() bool                    { return false }
func contextMenu(bool) error                      { return errors.New("此系统不支持右键分享。") }
func notify(string, string)                       {}
