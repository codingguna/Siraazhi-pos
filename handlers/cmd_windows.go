//go:build windows
// +build windows

package handlers

import (
	"os/exec"
	"syscall"
)

// hideCmdWindow prevents Windows from flashing a console window when running child commands (e.g. reg.exe).
func hideCmdWindow(cmd *exec.Cmd) {
	const createNoWindow = 0x08000000
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNoWindow,
	}
}
