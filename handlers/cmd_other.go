//go:build !windows
// +build !windows

package handlers

import "os/exec"

func hideCmdWindow(cmd *exec.Cmd) {}
